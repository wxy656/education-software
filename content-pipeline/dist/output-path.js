import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
const protectedRoots = [
    "/data/英语资料",
    "/data/edu-content/series",
    "/data/edu-content/user-data",
    "/data/project-other/education_software/_local-data/english-prepared",
];
function resolvedForWrite(path) {
    if (existsSync(path))
        return realpathSync(path);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Output path is a dangling symlink: ${path}`);
    }
    return join(resolvedForWrite(dirname(path)), basename(path));
}
export function outputPath(path, readonlyRoots = []) {
    const resolved = resolvedForWrite(resolve(path));
    for (const root of [...protectedRoots, ...readonlyRoots]) {
        const rel = relative(resolvedForWrite(resolve(root)), resolved);
        if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
            throw new Error(`Output path is inside a read-only input directory: ${path}`);
        }
    }
    return resolved;
}
