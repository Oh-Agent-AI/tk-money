import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'

// The caller checks the protected exchange directory before using this reader.
export function readAuthoritySnapshot(
  path: string, uid: number, gid: number, maxBytes: number, afterOpen?: (fd: number) => void, afterRead?: (fd: number) => void
): Buffer {
  // Windows does not supply the POSIX owner/mode/nlink/O_NOFOLLOW contract.
  // Do not allow an apparent ACL/mode match to acknowledge authority there.
  if (process.platform === 'win32') throw Error('POSIX_AUTHORITY_REQUIRED')
  function readOnce(allowReplacement: boolean) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      afterOpen?.(fd)
      const st = fstatSync(fd)
      if (!st.isFile() || st.uid !== uid || st.gid !== gid || (st.mode & 0o7777) !== 0o640 ||
          st.size > maxBytes) throw Error('FILE_PERMISSIONS')
      // A heartbeat rename can unlink the inode between open and fstat. Close it
      // without reading and require a linked file at the same path on the next open.
      if (allowReplacement && st.nlink === 0) return
      if (st.nlink !== 1) throw Error('FILE_PERMISSIONS')
      const buffer = Buffer.alloc(maxBytes + 1)
      const size = readSync(fd, buffer, 0, buffer.length, 0)
      if (size !== st.size) throw Error('FILE_LENGTH')
      afterRead?.(fd)
      const after = fstatSync(fd)
      if (!after.isFile() || after.uid !== uid || after.gid !== gid || (after.mode & 0o7777) !== 0o640 ||
          after.size !== st.size || after.mtimeMs !== st.mtimeMs) throw Error('FILE_PERMISSIONS')
      // Same atomic replacement during read: discard *all* bytes and reopen once.
      if (allowReplacement && after.nlink === 0) return
      if (after.nlink !== 1 || after.ctimeMs !== st.ctimeMs) throw Error('FILE_PERMISSIONS')
      return buffer.subarray(0, size)
    } finally { closeSync(fd) }
  }

  const snapshot = readOnce(true) ?? readOnce(false)
  if (!snapshot) throw Error('FILE_PERMISSIONS')
  return snapshot
}
