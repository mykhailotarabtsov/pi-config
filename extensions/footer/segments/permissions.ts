import type { RenderedSegment, SegmentContext } from "../types.js";
import { applyColor } from "../theme.ts";

interface PermissionGateState {
  mode?: unknown;
  safeOperationsEnabled?: unknown;
}

function readPermissionGateState(): PermissionGateState | undefined {
  return (globalThis as Record<string, unknown>).__permissionGate as PermissionGateState | undefined;
}

export const permissionsSegment = {
  id: "permissions" as const,
  render(ctx: SegmentContext): RenderedSegment {
    const state = readPermissionGateState();
    const label = applyColor(ctx.theme, "dim", "Permissions:");
    // No state means the permission-gate extension is not loaded in this session.
    if (state === undefined) {
      return { content: `${label} ${applyColor(ctx.theme, "dim", "OFF")}`, visible: true };
    }
    const mode = state.mode === "guard" ? "GUARDED" : state.mode === "off" ? "OFF" : "BYPASS";
    const color = mode === "GUARDED" ? "warning" : mode === "OFF" ? "error" : "success";
    return { content: `${label} ${applyColor(ctx.theme, color, mode)}`, visible: true };
  },
};
