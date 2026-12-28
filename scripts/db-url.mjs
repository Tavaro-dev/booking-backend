// The database address for psql and pg_dump, which refuse what only Prisma knows. With a name: the same server, that database.
const [url, name] = process.argv.slice(2);
const u = new URL(url);
for (const key of ['schema', 'connection_limit', 'pool_timeout', 'pgbouncer']) u.searchParams.delete(key);
if (name) u.pathname = `/${name}`;
console.log(u.href);
