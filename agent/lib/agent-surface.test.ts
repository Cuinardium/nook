import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { disableTool } from "eve/tools";
import { isHarness } from "eve/experimental/harness";
import agent from "../agent.ts";
import delegate from "../tools/agent.ts";
import webFetch from "../tools/web_fetch.ts";
import webSearch from "../tools/web_search.ts";

describe("agent surface", () => {
  it("disables the network and delegation tools", () => {
    for (const tool of [delegate, webFetch, webSearch]) {
      assert.deepEqual(tool, disableTool());
    }
  });

  it("wraps eve's default harness instead of replacing it", () => {
    // `{ replace }` and `false` are the mounts that drop compaction, retries
    // and the tool-output budget; a bare harness keeps them.
    assert.equal(isHarness(agent.experimental?.harness), true);
  });
});
