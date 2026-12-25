/** Shared runtime base URLs resolved via `import.meta.url` inside `src/main.ts`. */
let teacherAssetsBase = "";
let cubismRuntimeUrl = "";

export function setPluginAssetUrls(urls: { teacherBase: string; cubismRuntimeUrl: string }): void {
	teacherAssetsBase = urls.teacherBase.replace(/\/?$/, "/");
	cubismRuntimeUrl = urls.cubismRuntimeUrl;
}

export function getTeacherAssetsBase(): string {
	return teacherAssetsBase;
}

export function getCubismRuntimeUrl(): string {
	return cubismRuntimeUrl;
}

export function resolveTeacherAssetUrl(relOrLegacyPath: string): string {
	const cleaned = relOrLegacyPath.replace(/^\/?companion\/teacher\//, "").replace(/^\/+/, "");
	return teacherAssetsBase ? `${teacherAssetsBase}${cleaned}` : cleaned;
}
