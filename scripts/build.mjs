import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, "dist");

try {
	if (fs.lstatSync(output).isSymbolicLink()) {
		throw new Error("Refusing to build into a symlinked dist directory.");
	}
	try {
		fs.lstatSync(path.join(output, "data"));
		throw new Error("Refusing to build over dist/data; preserve plugin data outside dist first.");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
} catch (error) {
	if (error.code !== "ENOENT") throw error;
}

fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(path.join(output, "assets"), { recursive: true });

// Bundle frontend main (ESM, browser)
const frontend = await build({
	absWorkingDir: root,
	entryPoints: ["src/main.ts"],
	outfile: path.join(output, "main.js"),
	format: "esm",
	platform: "browser",
	target: "es2022",
	bundle: true,
	minify: true,
	legalComments: "eof",
	jsx: "automatic",
	define: {
		"process.env.NODE_ENV": '"production"',
	},
	metafile: true,
});

// Bundle lazy Cubism WebGL runtime chunk (only imported when user selects Cubism engine)
await build({
	absWorkingDir: root,
	entryPoints: ["src/ui/cubism-runtime.ts"],
	outfile: path.join(output, "assets", "cubism-runtime.js"),
	format: "esm",
	platform: "browser",
	target: "es2022",
	bundle: true,
	minify: true,
	legalComments: "eof",
	define: {
		"process.env.NODE_ENV": '"production"',
	},
});

// Bundle backend (CJS, node)
const backend = await build({
	absWorkingDir: root,
	entryPoints: ["src/backend.ts"],
	outfile: path.join(output, "backend.cjs"),
	format: "cjs",
	platform: "node",
	target: "es2022",
	bundle: true,
	minify: true,
	legalComments: "eof",
	metafile: true,
});

for (const result of [frontend, backend]) {
	for (const input of Object.keys(result.metafile.inputs)) {
		if (!input.startsWith("src/") && !input.startsWith("node_modules/")) {
			throw new Error(`Unexpected runtime input: ${input}`);
		}
	}
}

// Compile scoped Tailwind v4 utilities (zero preflight reset)
const twBin = path.join(root, "node_modules", ".bin", "tailwindcss");
const twRes = spawnSync(twBin, ["-i", path.join(root, "src", "styles.css"), "-o", path.join(output, "styles.css"), "--minify"], {
	cwd: root,
	stdio: "inherit",
});
if (twRes.error) throw twRes.error;
if (twRes.status !== 0) throw new Error(`Tailwind CSS compilation failed (${twRes.status})`);

// Copy manifest & assets
fs.copyFileSync(path.join(root, "manifest.json"), path.join(output, "manifest.json"));
fs.cpSync(path.join(root, "assets"), path.join(output, "assets"), { recursive: true });

// Validate dist paths & measure total size
const safeSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
let count = 0;
let totalBytes = 0;
function walk(dir, rel = "") {
	for (const name of fs.readdirSync(dir).sort()) {
		if (!safeSegment.test(name)) {
			throw new Error(`Unsafe plugin package segment: ${rel ? `${rel}/${name}` : name}`);
		}
		const full = path.join(dir, name);
		const st = fs.lstatSync(full);
		if (st.isSymbolicLink()) throw new Error(`Refusing symlink in dist: ${full}`);
		if (st.isDirectory()) {
			walk(full, rel ? `${rel}/${name}` : name);
		} else if (st.isFile()) {
			count += 1;
			totalBytes += st.size;
		}
	}
}
walk(output);

const mb = (totalBytes / (1024 * 1024)).toFixed(2);
console.log(`Built live2d-companion: ${count} files, ${mb} MiB -> ${output}`);
if (count > 768) throw new Error(`Too many files in dist (${count} > 768)`);
if (totalBytes > 48 * 1024 * 1024) throw new Error(`dist exceeds 48 MiB (${mb} MiB)`);
