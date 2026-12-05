// Fetches GitHub stats for a user and writes them as plain text between the <!-- stats:start --> and <!-- stats:end --> markers in README.md.
//
// Env:
//   GITHUB_TOKEN  token for the GraphQL API (a PAT includes private activity)
//   STATS_USER    GitHub username to report on
//   README_PATH   optional, defaults to README.md

const fs = require('fs')

const token = process.env.GITHUB_TOKEN
const login = process.env.STATS_USER
const readmePath = process.env.README_PATH || 'README.md'

// Each stat is its own small query because large combined queries can time out with a 502.
const queries = {
  commits: `
    query ($login: String!) {
      user(login: $login) {
        contributionsCollection {
          totalCommitContributions
          restrictedContributionsCount
        }
      }
    }
  `,
  contributedTo: `
    query ($login: String!) {
      user(login: $login) {
        repositoriesContributedTo(first: 1, contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]) { totalCount }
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

const starsQuery = `
  query ($login: String!, $after: String) {
    user(login: $login) {
      repositories(first: 100, after: $after, ownerAffiliations: OWNER, privacy: PUBLIC) {
        nodes { stargazerCount }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`

const retryDelays = [5000, 15000, 30000]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Retries on network errors and 5xx responses, which the GitHub API returns intermittently.
async function graphql (query, variables) {
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `bearer ${token}`,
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
    if (!json.data.user) throw new Error(`User ${login} not found`)
    return json.data
  }
}

async function userStat (name) {
  const { user } = await graphql(queries[name], { login })
  return user
}

async function totalStars () {
  let stars = 0
  let after = null
  do {
    const { user } = await graphql(starsQuery, { login, after })
    for (const repo of user.repositories.nodes) stars += repo.stargazerCount
    after = user.repositories.pageInfo.hasNextPage ? user.repositories.pageInfo.endCursor : null
  } while (after)
  return stars
}

async function main () {
  if (!token) throw new Error('GITHUB_TOKEN is not set')
  if (!login) throw new Error('STATS_USER is not set')

  const { contributionsCollection: c } = await userStat('commits')
  const stats = [
    ['Stars earned', await totalStars()],
    ['Commits in the last year', c.totalCommitContributions + c.restrictedContributionsCount],
    ['Pull requests', (await userStat('pullRequests')).pullRequests.totalCount],
    ['Issues', (await userStat('issues')).issues.totalCount],
    ['Repositories contributed to in the last year', (await userStat('contributedTo')).repositoriesContributedTo.totalCount]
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
