import type {
  BrowseMediaResult,
  FolderBrowseScope,
  LibraryRootSetting,
  MediaRootInfo,
} from '../../core/models';

export interface FolderBreadcrumbSegment {
  label: string;
  path: string;
}

export interface FolderRootChoice {
  label: string;
  path: string;
}

export function buildFolderBrowseParams(
  targetPath: string | null | undefined,
  scope: FolderBrowseScope,
): Record<string, string> | undefined {
  const trimmed = targetPath?.trim() ?? '';
  if (scope === 'filesystem') {
    return {
      path: trimmed.length > 0 ? trimmed : '/',
      scope: 'filesystem',
    };
  }
  return trimmed.length > 0 ? { path: trimmed } : undefined;
}

export function canConfirmFolderSelection(
  current: BrowseMediaResult | null,
  scope: FolderBrowseScope,
): boolean {
  if (!current) return false;
  if (scope === 'filesystem' && current.path.trim() === '/') {
    return false;
  }
  return true;
}

export function buildFolderBreadcrumbs(
  current: BrowseMediaResult | null,
): FolderBreadcrumbSegment[] {
  if (!current) return [];
  const root = current.mountRoot || '/';
  const segments: FolderBreadcrumbSegment[] = [{ label: root, path: root }];
  if (current.path === root) {
    return segments;
  }

  const rootNoTrailing = root.replace(/\/+$/, '');
  const matchesRoot =
    root === '/'
      ? current.path.startsWith('/')
      : current.path === root || current.path.startsWith(`${rootNoTrailing}/`);

  if (!matchesRoot) {
    const fallbackSegments: FolderBreadcrumbSegment[] = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of current.path.split('/').filter(Boolean)) {
      acc = `${acc}/${part}`;
      fallbackSegments.push({ label: part, path: acc });
    }
    return fallbackSegments;
  }

  const rel = current.path.slice(root.length).replace(/^\/+/, '');
  if (!rel) return segments;

  let acc = rootNoTrailing;
  for (const part of rel.split('/').filter(Boolean)) {
    acc = `${acc}/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function buildFolderRootChoices(
  presetRoots: readonly LibraryRootSetting[],
  detectedRoots: readonly MediaRootInfo[],
  scope: FolderBrowseScope,
): FolderRootChoice[] {
  const map = new Map<string, FolderRootChoice>();
  if (scope === 'filesystem') {
    map.set('/', { label: '/ (Container Root)', path: '/' });
  }
  for (const preset of presetRoots) {
    const path = preset.containerPath.trim();
    if (!path || map.has(path)) continue;
    const label = preset.label.trim();
    map.set(path, {
      label: label ? `${label} (${path})` : path,
      path,
    });
  }
  for (const root of detectedRoots) {
    const path = root.path.trim();
    if (!path || map.has(path)) continue;
    map.set(path, { label: path, path });
  }
  return [...map.values()];
}

export function isFolderRootChipActive(
  current: BrowseMediaResult | null,
  chipPath: string,
  scope: FolderBrowseScope,
): boolean {
  if (!current) return false;
  if (scope === 'roots') {
    return current.mountRoot === chipPath;
  }
  if (chipPath === '/') {
    return current.path === '/';
  }
  const normalizedChip = chipPath.replace(/\/+$/, '');
  return current.path === normalizedChip || current.path.startsWith(`${normalizedChip}/`);
}
