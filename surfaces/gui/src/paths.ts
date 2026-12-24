// Last path segment, for displaying a workspace/root as its folder name. Splits on both
// separators: the sidecar reports paths in the OS's native form, so a Windows workspace
// ("C:\Users\X\proj") must not render as one giant segment.
export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;

/** What to call a conversation's folder. The one MimiWork makes for a conversation is named for
 *  its id ("5154f540-083"), which tells nobody anything. */
export const folderName = (p: string) => /^[0-9a-f]{8}-[0-9a-f]{3}$/.test(baseName(p)) ? "Temporary space" : baseName(p);
