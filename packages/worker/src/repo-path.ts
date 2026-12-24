import { isAbsolutePathLike, normalizeRepoPath, say } from "@agent-brain/shared";
import type { ProjectBrainDO } from "./brain-do.js";

/**
 * The file of the repository an agent means. It often has only the path on its own machine: then the code
 * map says from where on it is the repository's. Kept as it came, it would never match anything.
 */
export function pathPlacer(stub: DurableObjectStub<ProjectBrainDO>, projectId: string) {
  return async (raw: string): Promise<string> => {
    const path = normalizeRepoPath(raw);
    const parts = path.split("/").slice(0, 64);
    if (!isAbsolutePathLike(path) && !path.startsWith("~") && !parts.includes("..")) return raw;
    const known = await stub.knownFile({ projectId, paths: parts.map((_, i) => parts.slice(i).join("/")).filter(Boolean) });
    if (known) return known;
    throw new Error(say(
      `'${path.slice(0, 200)}' depoda bir dosyaya bağlanamadı (yeni olabilir). Yolu depo köküne göre yaz, ör. src/a.ts.`,
      `'${path.slice(0, 200)}' could not be matched to a file in the repository (it may be new). Write the path from the root of the repository, e.g. src/a.ts.`
    ));
  };
}
