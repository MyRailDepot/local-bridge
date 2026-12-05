// The live logic of the track diagram's switch pieces (spec 2026-12-05-tco-track-diagram-design.md,
// lot 2): which route their accessories open, and the commands « next route » and « set all
// straight » send. Pure: the session service and the command service call it.
import type { SessionAccessory } from '../protocol/train.types';
import type { SessionSwitch, SwitchState } from '../protocol/switch.types';

export type Output = 'active' | 'inactive';

export interface OutputCommand {
  accessoryId: string;
  position: Output;
}

/** The output that puts a turnout in `position`, given which output its wiring calls deviated. */
export function outputFor(position: 'straight' | 'deviated', acc: Pick<SessionAccessory, 'deviatedPosition'>): Output {
  const deviated = acc.deviatedPosition ?? 'active';
  if (position === 'deviated') return deviated;
  return deviated === 'active' ? 'inactive' : 'active';
}

/** The index of the open route, -1 when none matches, null when a position is unknown. */
function openRoute(sw: SessionSwitch, accessories: Map<string, SessionAccessory>): number | null {
  let unknown = false;
  for (const [index, route] of sw.routes.entries()) {
    let matches = true;
    for (const req of route.requires) {
      const acc = accessories.get(req.accessoryId);
      if (!acc || acc.position === null) { unknown = true; matches = false; continue; }
      if (acc.position !== outputFor(req.position, acc)) matches = false;
    }
    if (matches) return index;
  }
  return unknown ? null : -1;
}

export function switchState(sw: SessionSwitch, accessories: Map<string, SessionAccessory>): SwitchState {
  const index = openRoute(sw, accessories);
  if (index === null) return { id: sw.id, state: 'unknown' };
  if (index === -1) return { id: sw.id, state: 'closed' };
  return { id: sw.id, state: 'open', route: index };
}

/** The commands that set the switch's next route; from unknown or closed, its first route. */
export function nextRouteCommands(
  sw: SessionSwitch,
  accessories: Map<string, SessionAccessory>,
): OutputCommand[] | 'unknown-accessory' {
  if (sw.routes.length === 0) return [];
  const ids = sw.routes.flatMap((r) => r.requires.map((q) => q.accessoryId));
  if (ids.some((id) => !accessories.has(id))) return 'unknown-accessory';
  const index = openRoute(sw, accessories) ?? -1;
  const next = sw.routes[(index + 1) % sw.routes.length]!;
  const commands: OutputCommand[] = [];
  for (const req of next.requires) {
    const acc = accessories.get(req.accessoryId)!;
    const position = outputFor(req.position, acc);
    if (acc.position !== position) commands.push({ accessoryId: acc.id, position });
  }
  return commands;
}

/** Every turnout of the session set straight, in the session's order. */
export function straightCommands(accessories: SessionAccessory[]): OutputCommand[] {
  return accessories
    .filter((a) => a.type === 'turnout')
    .map((a) => ({ accessoryId: a.id, position: outputFor('straight', a) }));
}
