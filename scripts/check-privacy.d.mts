export const MAX_CONTENT_BUNDLE_BYTES: number;

export interface ScanResult {
  ok: boolean;
  violations: string[];
  contentBundleBytes: number | null;
  filesScanned: number;
}

export function scanText(content: string, fileLabel: string): string[];
type ZipEntry = { name: string; data: Buffer };
export function readZipEntries(zipPath: string): ZipEntry[];
export function scanZipEntries(
  entries: ZipEntry[],
  zipPath: string,
  options?: { maxContentBytes?: number },
): ScanResult;
export function scanDirectory(dirPath: string, options?: { maxContentBytes?: number }): ScanResult;
export function scanZipFile(zipPath: string, options?: { maxContentBytes?: number }): ScanResult;
