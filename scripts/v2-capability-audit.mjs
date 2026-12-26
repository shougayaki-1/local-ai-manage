// Closed synthetic input only. No live discovery or operator options.
if (process.argv.length !== 2) {
  console.error('引数は指定できません。');
  process.exitCode = 2;
} else {
  const { capabilitySamples } = await import('../test/fixtures/capability-samples.ts');
  console.log(JSON.stringify(await capabilitySamples(), null, 2));
}
