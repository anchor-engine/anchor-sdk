const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const outputDirectory = path.resolve(__dirname, '..', 'dist', 'esm');
mkdirSync(outputDirectory, { recursive: true });
writeFileSync(path.join(outputDirectory, 'package.json'), '{"type":"module"}\n');
