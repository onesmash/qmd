/**
 * qmd.test.ts - Tests for qmd CLI entry point
 */

import { describe, test, expect } from "./testing.ts";
import { readFile } from "node:fs/promises";

describe("qmd CLI cleanup", () => {
  test("qmd.ts should import disposeDefaultApiClient from llm.ts", async () => {
    // Verify that qmd.ts properly imports the cleanup function for API client
    const qmdSource = await readFile("src/qmd.ts", "utf8");
    
    // Check that disposeDefaultApiClient is imported (not the deprecated disposeDefaultLlamaCpp)
    const hasImport = /import\s+{[^}]*disposeDefaultApiClient[^}]*}\s+from\s+["']\.\/llm\.ts["']/.test(qmdSource);
    
    expect(hasImport).toBe(true);
  });
  
  test("disposeDefaultApiClient function exists in llm.ts", async () => {
    // Verify the function exists and is callable
    const { disposeDefaultApiClient } = await import("./llm.ts");
    
    expect(typeof disposeDefaultApiClient).toBe("function");
    
    // Should not throw when called
    await expect(disposeDefaultApiClient()).resolves.toBeUndefined();
  });
  
  test("deprecated disposeDefaultLlamaCpp still exists for backward compatibility", async () => {
    // Verify the deprecated function exists but warns users
    const { disposeDefaultLlamaCpp } = await import("./llm.ts");
    
    expect(typeof disposeDefaultLlamaCpp).toBe("function");
    
    // Should work but is deprecated
    await expect(disposeDefaultLlamaCpp()).resolves.toBeUndefined();
  });
});
