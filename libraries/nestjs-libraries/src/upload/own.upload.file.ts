import { accessSync, constants, lstatSync, realpathSync } from 'fs';
import { resolve, sep } from 'path';

/**
 * DappGo: publishing re-downloaded our own uploads through the public URL, once
 * per channel. For a URL of the local storage this returns the file on disk, so
 * the media readers can open it directly. Undefined (read over HTTP as before)
 * unless DAPPGO_READ_OWN_UPLOADS_FROM_DISK=true, the storage is local, the URL
 * is under FRONTEND_URL/uploads/ and the file exists inside UPLOAD_DIRECTORY.
 */
export function ownUploadFile(url: string): string | undefined {
  const { FRONTEND_URL, UPLOAD_DIRECTORY, STORAGE_PROVIDER } = process.env;
  const prefix = `${FRONTEND_URL}/uploads/`;
  if (
    process.env.DAPPGO_READ_OWN_UPLOADS_FROM_DISK !== 'true' ||
    (STORAGE_PROVIDER || 'local') !== 'local' ||
    !FRONTEND_URL ||
    !UPLOAD_DIRECTORY ||
    !url?.startsWith(prefix) ||
    // stored names are plain: a query or an escape is left to the web server
    /[?#%]/.test(url)
  ) {
    return undefined;
  }

  const base = resolve(UPLOAD_DIRECTORY);
  const file = resolve(base, `./${url.slice(prefix.length)}`);
  try {
    // where the file really is, after `..` and every symlink on the way
    if (!realpathSync(file).startsWith(realpathSync(base) + sep)) {
      return undefined;
    }

    // a symlink is never an upload, and an empty or unreadable file is left to
    // the web server, which reports it
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size === 0) {
      return undefined;
    }
    accessSync(file, constants.R_OK);
    return file;
  } catch {
    return undefined;
  }
}
