// Fetches GitHub stats for a user and writes them as plain text between the <!-- stats:start --> and <!-- stats:end --> markers in README.md.
//
// Env:
//   GITHUB_TOKEN    token for the GraphQL API (a PAT includes private activity)
//   WORKFLOW_TOKEN  optional, the workflow's own token, used to read the user's shared private contribution count
//   STATS_USER      GitHub username to report on
//   README_PATH     optional, defaults to README.md

const fs = require('fs')

const token = process.env.GITHUB_TOKEN
const workflowToken = process.env.WORKFLOW_TOKEN
const login = process.env.STATS_USER
const readmePath = process.env.README_PATH || 'README.md'

// Each stat is its own small query because large combined queries can time out with a 502.
const queries = {
  years: `
    query ($login: String!) {
      user(login: $login) {
        contributionsCollection { contributionYears }
      }
    }
  `,
  commits: `
    query ($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        contributionsCollection(from: $from, to: $to) {
          totalCommitContributions
          restrictedContributionsCount
        }
      }
    }
  `,
  contributedTo: `
    query ($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        contributionsCollection(from: $from, to: $to) {
          commitContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner } }
          issueContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner } }
          pullRequestContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner } }
          pullRequestReviewContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner } }
        }
      }
    }
  `,
  pullRequests: `
    query ($login: String!) {
      user(login: $login) {
        pullRequests(first: 1) { totalCount }
      }
    }
  `,
  issues: `
    query ($login: String!) {
      user(login: $login) {
        issues(first: 1) { totalCount }
      }
    }
  `
}

const orgsQuery = `
  query ($login: String!) {
    user(login: $login) {
      organizations(first: 100) { nodes { login } }
    }
  }
`

const userStarsQuery = `
  query ($login: String!, $after: String) {
    owner: user(login: $login) {
      repositories(first: 100, after: $after, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false) {
        nodes { stargazerCount }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`

const orgStarsQuery = `
  query ($login: String!, $after: String) {
    owner: organization(login: $login) {
      repositories(first: 100, after: $after, privacy: PUBLIC, isFork: false) {
        nodes { stargazerCount }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`

const retryDelays = [5000, 15000, 30000]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Retries on network errors and 5xx responses, which the GitHub API returns intermittently.
async function graphql (query, variables, authToken = token) {
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `bearer ${authToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'readme-stats-workflow'
        },
        body: JSON.stringify({ query, variables })
      })
    } catch (err) {
      if (attempt >= retryDelays.length) throw err
      console.log(`Request failed (${err.message}), retrying in ${retryDelays[attempt] / 1000}s`)
      await sleep(retryDelays[attempt])
      continue
    }
    if (res.status >= 500 && attempt < retryDelays.length) {
      console.log(`GitHub API returned ${res.status}, retrying in ${retryDelays[attempt] / 1000}s`)
      await sleep(retryDelays[attempt])
      continue
    }
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}: ${await res.text()}`)
    const json = await res.json()
    if (json.errors) throw new Error(`GitHub API errors: ${JSON.stringify(json.errors)}`)
    return json.data
  }
}

async function userStat (name, variables = {}) {
  const { user } = await graphql(queries[name], { login, ...variables })
  if (!user) throw new Error(`User ${login} not found`)
  return user
}

// GitHub only reports contributions one year at a time, so all-time totals are summed over each year the user has contributions.
async function contributionYears () {
  return (await userStat('years')).contributionsCollection.contributionYears
}

function yearRange (year) {
  const end = new Date(`${year}-12-31T23:59:59Z`)
  const now = new Date()
  return { from: `${year}-01-01T00:00:00Z`, to: (end < now ? end : now).toISOString() }
}

// Counts distinct repositories, including the user's own, with any commit, issue, pull request, or review.
async function reposContributedTo (years) {
  const repos = new Set()
  for (const year of years) {
    const c = (await userStat('contributedTo', yearRange(year))).contributionsCollection
    for (const list of Object.values(c)) for (const { repository } of list) repos.add(repository.nameWithOwner)
  }
  return repos.size
}

// Logs which account the token belongs to so the run log shows whether the personal access token was used.
async function logTokenOwner () {
  try {
    const { viewer } = await graphql('query { viewer { login } }')
    console.log(`Authenticated as ${viewer.login}`)
  } catch (err) {
    console.log(`Not authenticated as a user, so private activity will not be counted (${err.message})`)
  }
}

// Adds the user's private contributions to their commits. GitHub reports private contributions as 0 when the token belongs to the user, so they are read with the workflow token instead.
async function totalCommits (years) {
  let commits = 0
  let ownPrivate = 0
  let workflowPrivate = 0
  let useWorkflowToken = Boolean(workflowToken)
  for (const year of years) {
    const { contributionsCollection: c } = await userStat('commits', yearRange(year))
    commits += c.totalCommitContributions
    ownPrivate += c.restrictedContributionsCount
    if (!useWorkflowToken) continue
    try {
      const { user } = await graphql(queries.commits, { login, ...yearRange(year) }, workflowToken)
      workflowPrivate += user.contributionsCollection.restrictedContributionsCount
    } catch (err) {
      console.log(`Could not read private contributions with the workflow token (${err.message})`)
      useWorkflowToken = false
    }
  }
  if (!useWorkflowToken) return commits + ownPrivate
  console.log(`Private contributions: ${workflowPrivate} with the workflow token, ${ownPrivate} with the personal access token`)
  return commits + Math.max(workflowPrivate, ownPrivate)
}

async function starsFor (query, ownerLogin) {
  let stars = 0
  let after = null
  do {
    const { owner } = await graphql(query, { login: ownerLogin, after })
    for (const repo of owner.repositories.nodes) stars += repo.stargazerCount
    after = owner.repositories.pageInfo.hasNextPage ? owner.repositories.pageInfo.endCursor : null
  } while (after)
  return stars
}

// Sums stars on the user's own public repos and the public repos of every organization they are a public member of, excluding forks.
async function totalStars () {
  let stars = await starsFor(userStarsQuery, login)
  console.log(`Stars on ${login}'s repos: ${stars}`)
  const { user } = await graphql(orgsQuery, { login })
  for (const { login: org } of user.organizations.nodes) {
    const orgStars = await starsFor(orgStarsQuery, org)
    console.log(`Stars on ${org}'s repos: ${orgStars}`)
    stars += orgStars
  }
  return stars
}

async function main () {
  if (!token) throw new Error('GITHUB_TOKEN is not set')
  if (!login) throw new Error('STATS_USER is not set')
  await logTokenOwner()

  const years = await contributionYears()
  console.log(`Contribution years: ${years.join(', ')}`)
  const stats = [
    ['Repos contributed to', await reposContributedTo(years)],
    ['Pull requests', (await userStat('pullRequests')).pullRequests.totalCount],
    ['Commits', await totalCommits(years)],
    ['Issues', (await userStat('issues')).issues.totalCount],
    ['Stars earned', await totalStars()]
  ]

  const fmt = n => n.toLocaleString('en-US')
  // GitHub strips CSS from READMEs, so a table with align="right" is used to float the stats right like an image.
  const block = [
    '<!-- stats:start -->',
    '<table align="right">',
    '  <tr>',
    '    <td>',
    '      <p>GitHub stats:</p>',
    '      <ul>',
    ...stats.map(([label, value]) => `        <li>${label}: ${fmt(value)}</li>`),
    '      </ul>',
    '    </td>',
    '  </tr>',
    '</table>',
    '<!-- stats:end -->'
  ].join('\n')

  const readme = fs.readFileSync(readmePath, 'utf8')
  const pattern = /<!-- stats:start -->[\s\S]*?<!-- stats:end -->/
  if (!pattern.test(readme)) throw new Error(`Stats markers not found in ${readmePath}`)
  const updated = readme.replace(pattern, block)

  if (updated === readme) {
    console.log('Stats unchanged.')
  } else {
    fs.writeFileSync(readmePath, updated)
    console.log('Stats updated:')
    for (const [label, value] of stats) console.log(`  ${label}: ${fmt(value)}`)
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
