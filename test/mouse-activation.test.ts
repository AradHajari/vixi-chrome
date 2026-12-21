import { describe, expect, it, vi } from "vitest";
import { activateForMouseInput } from "../src/background/tools/common";

describe("CDP mouse tab activation", () => {
  it("selects an inactive tab in its own window without focusing a window", async () => {
    const get = vi.fn().mockResolvedValue({ id: 42, windowId: 7, active: false });
    const update = vi.fn().mockResolvedValue({ id: 42, active: true });
    await activateForMouseInput(42, { get, update });
    expect(get).toHaveBeenCalledWith(42);
    expect(update).toHaveBeenCalledWith(42, { active: true });
  });

  it("does not update an already active tab", async () => {
    const get = vi.fn().mockResolvedValue({ id: 42, active: true });
    const update = vi.fn();
    await activateForMouseInput(42, { get, update });
    expect(update).not.toHaveBeenCalled();
  });
});
