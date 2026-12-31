const api = 'https://api.github.com/repos/LuigiVictorelli/afterthought/actions'

async function get(path) {
  const response = await fetch(api + path)
  if (!response.ok) throw Error(`GitHub answered ${response.status} when asked about its tests.`)
  return response.json()
}

// Throws unless GitHub's tests passed on this exact commit of main.
export async function assertTested(commit) {
  const { workflow_runs: [run] } = await get(`/workflows/foundation.yml/runs?branch=main&event=push&head_sha=${commit}`)
  if (run?.conclusion === 'success') return
  const { jobs } = run ? await get(`/runs/${run.id}/jobs`) : { jobs: [] }
  throw Error([
    `GitHub's tests have not passed on ${commit}, so nothing was built.`,
    ...jobs.filter(job => job.conclusion !== 'success').map(job => `${job.name}: ${job.conclusion ?? 'still running'}`),
    run?.html_url ?? 'They have not started.'
  ].join('\n'))
}
