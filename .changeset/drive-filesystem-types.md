---
"just-bash": patch
---

Export `DirentEntry`, `ReadFileOptions`, `WriteFileOptions`, core virtual path utilities (`DEFAULT_DIR_MODE`, `DEFAULT_FILE_MODE`, `MAX_SYMLINK_DEPTH`, `dirname`, `isSameOrDescendantPath`, `joinPath`, `normalizePath`, `resolvePath`, `validatePath`), and fatal execution error helpers (`isFatalExecutionError`, `rethrowFatalExecutionError`) from the root and browser entrypoints so external filesystem adapters can implement `IFileSystem` without duplicating core helpers.
