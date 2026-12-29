import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';

/** Works for any export name, `default` included. */
const exportAs = (name: string, value: string, index: number) =>
	`const json${index} = ${value};\nexport { json${index} as ${name} };`;

export function jsonifyPlugin(): Plugin {
	const MODULE_PREFIX = '\0json';
	const QUERY_PARAM = 'json'; // Will match imports like: import './module?json'
	let devServer: ViteDevServer;
	// URL to the export it serves, read afresh on each request: Vite invalidates a module when anything
	// it imports changes, so a stored copy would only go stale.
	const served = new Map<string, { id: string; key: string }>();
	const hotReload = new Set<string>();
	return {
		name: 'vite-plugin-jsonify',
		enforce: 'pre', // Run before other plugins
		configureServer(server) {
			devServer = server;
			server.middlewares.use('/@json', async (req, res, next) => {
				const { pathname } = new URL(`http://localhost${req.url}`);
				const source = served.get(pathname);
				if (!source) return next();
				try {
					const exp = await server.ssrLoadModule(source.id);
					if (!(source.key in exp)) return next();
					const type = pathname.endsWith('.webmanifest') ? 'manifest+json' : 'json';
					res.writeHead(200, { 'content-type': `application/${type}` });
					res.end(JSON.stringify(exp[source.key]));
				} catch (error) {
					next(error);
				}
			});
		},
		async handleHotUpdate({ server, file, modules }) {
			// Check if the changed file is one you care about
			const hotReloadId = file.replace(/\.(t|j)s$/i, '');
			if (hotReload.has(hotReloadId)) {
				if (!existsSync(file)) hotReload.delete(hotReloadId);
				else hotReload.add(hotReloadId);
				// Find the specific module in Vite's graph
				const module = server.moduleGraph.getModuleById(`\0json:${file}`);
				if (module) {
					// Invalidate just your module, causing Vite to re-run load/transform
					server.moduleGraph.invalidateModule(module);
					// Return the module so Vite sends the HMR update to the client
					return [module];
				}
			}
			// For other files, let Vite handle HMR normally
			return modules;
		},
		async resolveId(id, importer, options) {
			// Check if the import has our query parameter
			if (id.match(new RegExp(`\\?&?${QUERY_PARAM}(&.+)?`, 'i'))) {
				// Extract the base path and chunk name
				const [basePath] = id.split('?');
				hotReload.add(basePath);
				// Resolve the actual file path
				const resolved = await this.resolve(basePath, importer, {
					...options,
					skipSelf: true,
				});
				if (resolved) {
					// Create a virtual module that re-exports the original
					return `${MODULE_PREFIX}:${resolved.id}`;
				}
			}
			return null;
		},
		async load(id) {
			// Handle virtual module loading
			if (id.startsWith(MODULE_PREFIX)) {
				// Extract the chunk name and original file path
				const withoutPrefix = id.slice(MODULE_PREFIX.length);
				const colonIndex = withoutPrefix.indexOf(':');
				const originalId = withoutPrefix.slice(colonIndex + 1);
				if (this.environment.mode === 'build') {
					const resolved = await this.resolve(originalId);
					if (resolved) {
						// Load and parse the original module
						const result = await this.load(resolved);
						if (!result.exports?.length) return null;
						// Bound to a const rather than re-exported: Rolldown drops a module that only
						// re-exports, and `generateBundle` finds the chunk by this module's id.
						return result.exports
							.map(
								(v, i) =>
									`import { ${v} as source${i} } from '${originalId}';\n${exportAs(v, `source${i}`, i)}`,
							)
							.join('\n');
					}
				} else {
					const resolved = await this.resolve(originalId, id);
					if (resolved) {
						const exp = await devServer.ssrLoadModule(resolved.id);
						const exportStatements: string[] = [];
						const moduleExports = Object.keys(exp);
						if (moduleExports.length === 0)
							throw new Error('Json module should have at least one export');
						for (const key of moduleExports) {
							const baseUrl = originalId
								.replace(path.extname(originalId), '')
								.replace(this.environment.config.root, '');
							const url =
								key === 'default'
									? baseUrl
									: `${path.dirname(baseUrl)}/${key}.${path.basename(baseUrl)}`;
							served.set(url, { id: resolved.id, key });
							exportStatements.push(exportAs(key, `'/@json${url}'`, exportStatements.length));
						}
						return exportStatements.join('\n');
					}
				}
			}
			return null;
		},
		// Configure output chunking
		outputOptions(outputOptions) {
			const originalManualChunks = outputOptions.manualChunks ?? {};
			const originalAssetFileNames = outputOptions.assetFileNames;
			outputOptions.assetFileNames = (chunkInfo) => {
				const { originalFileNames } = chunkInfo;
				if (originalFileNames.some((v) => v.startsWith('virtual:json:')))
					return '[name]-[hash][extname]';
				if (typeof originalAssetFileNames === 'function')
					return originalAssetFileNames?.(chunkInfo);
				return 'assets/[name]-[hash][extname]';
			};
			outputOptions.manualChunks = (id, meta) => {
				// Check if this module is one of our virtual modules
				if (id.startsWith(MODULE_PREFIX)) {
					// Extract chunk name from virtual module ID
					const withoutPrefix = id.slice(MODULE_PREFIX.length + 1);
					return path.basename(withoutPrefix, path.extname(withoutPrefix));
				}
				if (typeof originalManualChunks === 'function')
					return originalManualChunks(id, meta);
				return null;
			};
			return outputOptions;
		},
		async generateBundle(_, bundle) {
			for (const [fileName, chunk] of Object.entries(bundle)) {
				if (chunk.type === 'chunk' && fileName.endsWith('.js')) {
					const jsonModules = chunk.moduleIds.filter((v) => v.startsWith('\0json:'));
					if (!jsonModules.length) continue;
					const originalModules = jsonModules.map((v) => v.replace(/\0json:/, ''));
					const dataUris = (
						await Promise.all(
							originalModules.map(async (v) => {
								const resolved = await this.resolve(v);
								if (resolved) {
									// Load and parse the original module
									const result = await this.load(resolved);
									if (!result.code) return null;
									return `data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`;
								}
							}),
						)
					).filter((v) => v !== undefined && v !== null);
					const exportStatements: string[] = [];
					for (const dataUri of dataUris) {
						const exp = (await import(dataUri)) as object;
						const moduleExports = Object.keys(exp);
						if (moduleExports.length === 0)
							throw new Error('Json module should have at least one export');
						for (const key of moduleExports) {
							const emitted = this.emitFile({
								type: 'asset',
								name: chunk.name,
								originalFileName: `virtual:json:${chunk.name}`,
								source: JSON.stringify(exp[key as keyof typeof exp]),
							});
							const url = this.getFileName(emitted);
							exportStatements.push(exportAs(key, `'/${url}'`, exportStatements.length));
						}
					}
					chunk.code = exportStatements.join('\n');
				}
			}
		},
	};
}
