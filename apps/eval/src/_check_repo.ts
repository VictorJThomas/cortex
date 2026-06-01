import { db, evalDatasets, eq } from '@cortex/db';

async function main() {
  await db.update(evalDatasets)
    .set({ name: 'fastapi-eval' })
    .where(eq(evalDatasets.id, '89b0b912-1813-4f69-ac0e-19361b287d62'));
  console.log('renamed to fastapi-eval');
  process.exit(0);
}
main();
