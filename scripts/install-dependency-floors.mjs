import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Lists CI's legs: each range's floors, and the highest release each range
// admits. With LEG set, installs that leg.

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const npm = (args, stdio) => execFileSync('npm', args, { encoding: 'utf8', stdio });

if (process.env.LEG) {
  const { name, install } = JSON.parse(process.env.LEG);
  console.log(`${name}: installing ${Object.entries(install).map(([pkg, version]) => `${pkg}@${version}`).join(', ')}`);
  npm(['install', '--no-save', ...Object.entries(install).map(([pkg, version]) => `${pkg}@${version}`)], 'inherit');
  const missed = Object.entries(install).filter(([pkg, version]) => read(`node_modules/${pkg}/package.json`).version !== version);
  if (missed.length > 0) {
    throw new Error(`node_modules doesn't hold ${missed.map(([pkg, version]) => `${pkg}@${version}`).join(', ')}`);
  }
  process.exit(0);
}

const manifest = read('package.json');
const ranges = new Map();
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  for (const [name, range] of Object.entries(manifest[field] ?? {})) {
    if (/[:/]/.test(range)) throw new Error(`${name} is declared as ${range}, which isn't a registry range, so this job has no floor to test for it`);
    if (ranges.has(name) && ranges.get(name) !== range) throw new Error(`${name} has two ranges, ${ranges.get(name)} and ${range}`);
    ranges.set(name, range);
  }
}

const order = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const bounds = new Map([...ranges].map(([name, range]) => {
  const lines = range.split('||').map((member) => {
    const admitted = [JSON.parse(npm(['view', `${name}@${member.trim()}`, 'version', '--json']))].flat();
    const prerelease = admitted.find((version) => !/^\d+\.\d+\.\d+$/.test(version));
    if (prerelease) throw new Error(`${name}'s range ${range} admits ${prerelease}, which isn't a plain release`);
    return admitted.sort(order);
  });
  const floors = [...new Set(lines.map((admitted) => admitted[0]))].sort(order);
  const highest = lines.flat().sort(order).at(-1);
  console.error(`${name}: ${range} has its floor${floors.length > 1 ? 's' : ''} at ${floors.join(', ')} and its highest release at ${highest}`);
  return [name, { floors, highest }];
}));

const lowest = Object.fromEntries([...bounds].map(([name, { floors }]) => [name, floors[0]]));
const legs = [{ name: 'lowest', install: lowest }];
for (const [name, { floors }] of bounds) {
  for (const floor of floors.slice(1)) legs.push({ name: `${name} ${floor}`, install: { ...lowest, [name]: floor } });
}
const highest = Object.fromEntries([...bounds].map(([name, bound]) => [name, bound.highest]));
if (!legs.some((leg) => Object.entries(highest).every(([name, version]) => leg.install[name] === version))) {
  legs.push({ name: 'highest', install: highest });
}
console.log(JSON.stringify(legs));
