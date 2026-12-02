// Imported first by every entry point, before any module that opens or writes files: what this process creates
// (database journals, scratch files, generated configs) is readable by root alone.
process.umask(0o077);
