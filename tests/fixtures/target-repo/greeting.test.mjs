import assert from "node:assert/strict";
import test from "node:test";
import { greet } from "./greeting.mjs";

test("greet returns a greeting", () => {
  assert.equal(greet("Andrés"), "Hello, Andrés!");
});
