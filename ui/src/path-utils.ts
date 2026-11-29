export type PathSeparator = "/" | "\\";

export interface PathCrumb {
  label: string;
  path: string;
}

interface PathRoot {
  path: string;
  label: string;
}

/** 文件面板路径分隔符。远端 SFTP 始终是 POSIX；本机 Windows canonicalize 使用 `\`。 */
export function pathSeparator(value: string): PathSeparator {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) ? "\\" : "/";
}

function pathRoot(value: string): PathRoot | null {
  if (value === "/") return { path: "/", label: "/" };

  const verbatimDrive = /^(\\\\\?\\[A-Za-z]:)(?:[\\/]|$)/.exec(value);
  if (verbatimDrive) {
    return { path: `${verbatimDrive[1]}\\`, label: verbatimDrive[1].slice(-2) };
  }
  const drive = /^([A-Za-z]:)[\\/]/.exec(value);
  if (drive) return { path: `${drive[1]}\\`, label: drive[1] };

  const verbatimUnc = /^(\\\\\?\\UNC\\[^\\/]+\\[^\\/]+)(?:[\\/]|$)/i.exec(value);
  if (verbatimUnc) {
    return { path: `${verbatimUnc[1]}\\`, label: verbatimUnc[1].replace(/^\\\\\?\\UNC\\/i, "\\\\") };
  }
  const unc = /^(\\\\[^\\/]+\\[^\\/]+)(?:[\\/]|$)/.exec(value);
  if (unc) return { path: `${unc[1]}\\`, label: unc[1] };

  return null;
}

export function pathIsRoot(value: string): boolean {
  if (!value) return false;
  const root = pathRoot(value);
  if (!root) return false;
  return value.replace(/[\\/]+$/, "") === root.path.replace(/[\\/]+$/, "");
}

/** 去尾部分隔符；根路径保留规范根形态，供 join/breadcrumb 直接复用。 */
export function trimPathEnd(value: string): string {
  const root = pathRoot(value);
  if (root) {
    const rest = value.slice(root.path.length - 1);
    if (!rest || /^[\\/]*$/.test(rest)) return root.path;
  }
  const sep = pathSeparator(value);
  let end = value.length;
  while (end > 0 && (value[end - 1] === sep || (sep === "\\" && value[end - 1] === "/"))) end--;
  return end === 0 && value.startsWith("/") ? "/" : value.slice(0, end);
}

export function joinPath(dir: string, name: string): string {
  const sep = pathSeparator(dir);
  const base = trimPathEnd(dir);
  if (!base) return `${sep}${name}`;
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`;
}

export function parentPath(value: string): string | null {
  if (!value || pathIsRoot(value)) return null;
  const sep = pathSeparator(value);
  const trimmed = trimPathEnd(value);
  const idx = trimmed.lastIndexOf(sep);
  if (idx < 0) return null;
  const dir = trimmed.slice(0, idx);
  if (!dir) return sep;
  if (sep === "\\" && (/^[A-Za-z]:$/.test(dir) || /^\\\\\?\\[A-Za-z]:$/.test(dir))) {
    return `${dir}\\`;
  }
  const root = pathRoot(dir);
  return root && root.path.replace(/[\\/]+$/, "") === dir ? root.path : dir;
}

export function pathBreadcrumbs(value: string): PathCrumb[] {
  if (!value) return [];
  const root = pathRoot(value);
  if (!root) {
    return value
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean)
      .reduce<PathCrumb[]>(
        (out, part) => {
          out.push({ label: part, path: `${out[out.length - 1].path.replace(/\/+$/, "")}/${part}` });
          return out;
        },
        [{ label: "/", path: "/" }],
      );
  }

  const crumbs: PathCrumb[] = [{ label: root.label, path: root.path }];
  const rest = value.slice(Math.max(root.path.length - 1, 0));
  for (const part of rest.split(/[\\/]+/).filter(Boolean)) {
    crumbs.push({ label: part, path: joinPath(crumbs[crumbs.length - 1].path, part) });
  }
  return crumbs;
}
