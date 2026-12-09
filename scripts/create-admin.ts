/** Administrator creation is now owner-authorized in /admin/administrators. */
console.error("Direct administrator creation is disabled. Bootstrap the first owner with `npm run platform-owner:create`; an active owner must create subsequent accounts in /admin/administrators.");
process.exitCode = 1;
