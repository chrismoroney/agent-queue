// Runs before the app starts, so it must work in old versions of Node too.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`\nAgent Queue needs Node 22.13 or later. You have ${process.version}.`);
  console.error('Install the current LTS version from https://nodejs.org, then run "npm install" and "npm start" again.\n');
  process.exit(1);
}
