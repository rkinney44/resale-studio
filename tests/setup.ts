// Runs in every test file (vitest setupFiles). After the file's last test, close the app's database connections and
// drop the databases that file created, so runs do not pile up databases and never reuse one another's.
import { afterAll } from "vitest";
import { dropTestDbs } from "./helpers";

afterAll(async () => { await dropTestDbs(); });
