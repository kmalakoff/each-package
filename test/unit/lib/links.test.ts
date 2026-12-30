import assert from 'assert';
import fs from 'fs';
import { safeRmSync } from 'fs-remove-compat';
import mkdirp from 'mkdirp-classic';
import path from 'path';
import url from 'url';
import packageLayers from '../../../src/lib/package-layers.ts';
import type { EachOptions } from '../../../src/types.ts';

const __dirname = path.dirname(typeof __filename !== 'undefined' ? __filename : url.fileURLToPath(import.meta.url));
const DIR = path.join(__dirname, '..', '..', '..', '.tmp', `ep-links-${process.pid}`);
const GROUP = path.join(DIR, 'group');

function writePackage(dir: string, name: string): void {
  mkdirp.sync(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
}

// a junction is a directory link that Windows allows without privileges
function link(target: string, at: string): void {
  fs.symlinkSync(target, at, 'junction');
}

describe('packageLayers with directory links', () => {
  before(() => safeRmSync(DIR, { recursive: true, force: true }));
  beforeEach(() => mkdirp.sync(GROUP));
  afterEach(() => safeRmSync(DIR, { recursive: true, force: true }));

  function names(options: EachOptions, expected: string[], done: (err?: Error) => void): void {
    packageLayers({ cwd: GROUP, ...options }, (err, entries) => {
      if (err || !entries) return done(err || new Error('no entries'));
      try {
        assert.deepEqual(entries.map((entry) => entry.package.name).sort(), expected);
      } catch (e) {
        return done(e as Error);
      }
      done();
    });
  }

  it('finds a package once when links also reach it', (done) => {
    writePackage(path.join(GROUP, 'real', 'p'), 'p');
    link(path.join(GROUP, 'real', 'p'), path.join(GROUP, 'one'));
    link(path.join(GROUP, 'real', 'p'), path.join(GROUP, 'two'));
    names({}, ['p'], done);
  });

  it('ends when links loop back to a parent or to each other', (done) => {
    writePackage(path.join(GROUP, 'a', 'p'), 'p');
    writePackage(path.join(GROUP, 'b', 'q'), 'q');
    link(GROUP, path.join(GROUP, 'a', 'up'));
    link(path.join(GROUP, 'b'), path.join(GROUP, 'a', 'to-b'));
    link(path.join(GROUP, 'a'), path.join(GROUP, 'b', 'to-a'));
    names({}, ['p', 'q'], done);
  });

  it('follows a link that leaves the tree', (done) => {
    writePackage(path.join(DIR, 'outside', 'o'), 'o');
    link(path.join(DIR, 'outside'), path.join(GROUP, 'linked'));
    names({}, ['o'], done);
  });
});
