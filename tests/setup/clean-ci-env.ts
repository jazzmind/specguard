// Tests describe their own environment. Provenance, runner and publish code read CI variables from
// process.env, so a run on a CI runner (GITHUB_ACTIONS, CI, GITHUB_SHA, ...) would otherwise turn
// "local" fixtures into "ci" ones. Tests that need CI set the variables themselves or pass an env.
for (const key of Object.keys(process.env)) {
  if (key === 'CI' || key === 'CONTINUOUS_INTEGRATION' || key === 'SPECGUARD_RUNNER' || key.startsWith('GITHUB_')) delete process.env[key];
}
