import fs from 'fs';
import Iterator, { type Entry } from 'fs-iterator';
import os from 'os';
import path from 'path';
import removeBOM from 'remove-bom-buffer';
import match from 'test-match';
import Graph, { type DependencyGraph } from 'topological-sort-group';
import { DEFAULT_EXCLUDES, GIT_DIR } from '../constants.ts';
import toList from './to-list.ts';

const concurrency = Math.min(64, Math.max(8, (os.cpus()?.length ?? 4) * 8));

export interface PackageEntry extends Entry {
  package: { name: string; dependencies: object; optionalDependencies: object };
}

import type { EachDoneCallback } from 'maximize-iterator';
import type { EachOptions } from '../types.ts';

export type Callback = (err: Error | null, entries?: PackageEntry[], graph?: DependencyGraph<PackageEntry>) => void;

export default function packageLayers(options: EachOptions, callback: Callback): void {
  const depth = typeof options.depth === 'undefined' ? Infinity : options.depth;

  const cwd = options.cwd || process.cwd();

  // a typed ignore is the whole skip list; exclude always adds to it
  const ignored = toList(options.ignore);
  const base = ignored.length ? ignored : DEFAULT_EXCLUDES;
  const matcher = match({ exclude: base.concat(toList(options.exclude)) });
  // depth is relative to the first level of packages (the root's own package.json is not a level, it is included via root: true)
  // depth is the count of package.json files below cwd, so folders without a package.json don't count
  const levels: Record<string, number> = {};
  // links reach a folder by many routes, loops included, so each real folder is entered once, or again from a shallower level
  const reals: Record<string, string> = { '.': path.resolve(cwd as string) };
  try {
    reals['.'] = fs.realpathSync(reals['.']);
  } catch (_err) {
    // the iterator reports an unreadable cwd
  }
  const entered: Record<string, number> = {};
  entered[reals['.']] = 0;

  const iterator = new Iterator(cwd as string, {
    filter: function filter(entry: Entry, cb: (err: Error | null, keep: boolean) => void): void {
      if (entry.stats?.isFile()) {
        // Only include package.json files
        if (entry.basename !== 'package.json') return cb(null, false);
        // Exclude root package.json unless --root flag is set
        if (!options.root && entry.path === 'package.json') return cb(null, false);
        return cb(null, true);
      }
      if (!(entry.stats?.isDirectory() || entry.realStats?.isDirectory())) return cb(null, false);
      if (entry.basename === GIT_DIR) return cb(null, false);
      if (!options.dot && entry.basename[0] === '.') return cb(null, false);
      if (!matcher(entry.basename)) return cb(null, false);
      const parent = path.dirname(entry.path);
      const parentLevel = levels[parent] || 0;
      // every package below here is at least parentLevel + 1 deep
      if (parentLevel + 1 > depth) return cb(null, false);
      const enter = (err: Error | null, real: string): void => {
        if (err || entered[real] <= parentLevel) return cb(null, false);
        entered[real] = parentLevel;
        reals[entry.path] = real;
        fs.stat(path.join(entry.fullPath, 'package.json'), (err) => {
          levels[entry.path] = parentLevel + (err ? 0 : 1);
          cb(null, true);
        });
      };
      if (entry.stats?.isSymbolicLink()) fs.realpath(entry.fullPath, enter);
      else enter(null, path.join(reals[parent], entry.basename));
    },
    callbacks: true,
    lstat: true,
  });
  const entries: PackageEntry[] = [];
  iterator.forEach(
    (entry: Entry, cb: EachDoneCallback): void => {
      const pkgEntry = entry as PackageEntry;
      if (!pkgEntry.stats?.isFile()) {
        cb();
        return;
      }
      fs.readFile(pkgEntry.fullPath, 'utf8', (err, contents) => {
        if (err) return cb(err);
        try {
          const pkg = JSON.parse(removeBOM(contents));
          if (pkg.private && !options.private) return cb();
          if (pkg.name === undefined) return cb(); // skip packages without names
          pkgEntry.package = pkg;
          entries.push(pkgEntry);
          cb();
        } catch (_err) {
          console.log(`Failed to parse JSON for ${pkgEntry.path}`);
          cb();
        }
      });
    },
    { concurrency: options.concurrency || concurrency, callbacks: true },
    (err) => {
      if (err) return callback(err);

      // full graph at one layer, sorted by relative path
      if (!options.topological) return callback(null, entries);

      // Build nodes map
      const nodes: Record<string, PackageEntry> = {};
      const dependencies: Record<string, string[]> = {};
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        nodes[entry.package.name] = entry;
        dependencies[entry.package.name] = [];
      }

      // Build dependencies from package.json dependencies and optionalDependencies
      for (let j = 0; j < entries.length; j++) {
        const e = entries[j];
        const deps = { ...(e.package.dependencies || {}), ...(e.package.optionalDependencies || {}) };
        for (const name in deps) {
          if (nodes[name]) {
            // this package depends on another package in the graph
            dependencies[e.package.name].push(name);
          }
        }
      }

      // Use Graph for cycle detection
      const graph = Graph.from<PackageEntry>({ nodes, dependencies });
      const { cycles, duplicates } = graph.sort();

      if (cycles && cycles.length) cycles.forEach((c) => console.log(`Skipping cycle: ${c.join(' -> ')}`));
      if (duplicates && duplicates.length) duplicates.forEach((d) => console.log(`Skipping duplicates: ${JSON.stringify(d.values.map((x) => x.path))}`));

      // Remove cyclic packages from the graph
      if (cycles && cycles.length) {
        const cyclicPackages: Record<string, boolean> = {};
        for (let ci = 0; ci < cycles.length; ci++) {
          const c = cycles[ci];
          for (let cj = 0; cj < c.length; cj++) {
            cyclicPackages[String(c[cj])] = true;
          }
        }
        for (const cyclicName in cyclicPackages) {
          delete nodes[cyclicName];
          delete dependencies[cyclicName];
        }
        // Remove references to cyclic packages from dependencies
        for (const key in dependencies) {
          const depList = dependencies[key];
          for (let di = depList.length - 1; di >= 0; di--) {
            if (cyclicPackages[depList[di]]) depList.splice(di, 1);
          }
        }
      }

      return callback(null, entries, { nodes, dependencies });
    }
  );
}
