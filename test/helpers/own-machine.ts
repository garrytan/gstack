/** A stand-in for the files that tell setup what computer it is on (GSTACK_MACHINE_ROOT, bin/gstack-telemetry-default.sh). */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface Machine { files?: Record<string, string | null>; zone?: string | null; timezone?: string }

/** Somebody's own Linux laptop in Los Angeles; `files` overrides a file or, with null, removes it. */
export function ownMachine(root: string, { files = {}, zone = 'America/Los_Angeles', timezone }: Machine = {}): string {
  const all: Record<string, string | null> = {
    'proc/1/cgroup': '0::/init.scope\n', 'proc/self/cgroup': '0::/user.slice\n',
    'proc/self/mountinfo': '22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n',
    'proc/version': 'Linux version 6.14.0-27-generic\n', 'proc/cpuinfo': 'flags\t\t: fpu vme de pse tsc msr\n',
    'sys/class/dmi/id/sys_vendor': 'LENOVO\n', 'sys/class/dmi/id/product_name': '21HM002UUS\n', ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  if (zone) fs.symlinkSync(`/usr/share/zoneinfo/${zone}`, path.join(root, 'etc/localtime'));
  if (timezone !== undefined) fs.writeFileSync(path.join(root, 'etc/timezone'), timezone);
  return root;
}
