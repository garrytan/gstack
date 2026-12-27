// Setup puts this in place of the link bin/gstack-redact-prepush where Git writes links as text files, as on Windows by default.
import * as path from 'node:path';
const r = Bun.spawnSync(['bash', '-p', path.join(import.meta.dir, 'gstack-redact-prepush-run'), '--clear-project-env', process.argv[2] ?? '', process.argv[3] ?? ''], { stdio: ['inherit', 'inherit', 'inherit'] });
process.exit(r.exitCode ?? 1);
