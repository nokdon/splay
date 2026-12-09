import type { Branch, Position, Snapshot, SnapshotUpdate, Turn, ViewState, Workspace } from "./types";

export class Navigation {
  private readonly workspaces = new Map<string, Workspace>();
  private spaceOrder: Workspace[] = [];
  private readonly spaceIndex = new Map<string, number>();
  private readonly branches = new Map<string, Branch>();
  private readonly branchesBySpace = new Map<string, Branch[]>();
  private readonly turns = new Map<string, Turn>();
  private readonly trails = new Map<string, Turn[]>();
  private readonly byDepth = new Map<string, Map<number, Turn>>();
  private readonly rails = new Map<string, { branches: Branch[]; slots: Map<string, number> }>();
  private readonly groupsByBranch = new Map<string, string[]>();
  readonly state: ViewState;

  constructor(snapshot: Snapshot, workspaceId: string) {
    this.state = snapshot.view ?? { workspaceId, positions: {}, offsets: {}, lastChild: {} };
    this.load(snapshot);
    this.selectWorkspace(workspaceId);
  }

  load(snapshot: Snapshot): void {
    const workspaceIndex = this.spaceIndex.get(this.state.workspaceId) ?? 0;
    this.spaceOrder = snapshot.workspaces;
    this.spaceIndex.clear();
    this.workspaces.clear();
    this.branches.clear();
    this.branchesBySpace.clear();
    this.turns.clear();
    this.trails.clear();
    this.byDepth.clear();
    this.rails.clear();
    this.groupsByBranch.clear();
    for (const [i, workspace] of snapshot.workspaces.entries()) {
      this.workspaces.set(workspace.id, workspace);
      this.spaceIndex.set(workspace.id, i);
    }
    for (const turn of snapshot.turns) this.indexTurn(turn);
    const siblings = new Map<string, string[]>();
    for (const branch of snapshot.branches) {
      this.branches.set(branch.id, branch);
      const workspaceBranches = this.branchesBySpace.get(branch.workspaceId) ?? [];
      workspaceBranches.push(branch);
      this.branchesBySpace.set(branch.workspaceId, workspaceBranches);
      if (!branch.fromBranchId || !branch.path) continue;
      let group = siblings.get(branch.forkTurnId);
      if (!group) siblings.set(branch.forkTurnId, group = [branch.fromBranchId]);
      group.push(branch.id);
    }
    for (const [fork, ids] of siblings) {
      const branches = ids.map(id => this.branches.get(id)!).filter(branch => !!branch.path);
      this.rails.set(fork, { branches, slots: new Map(branches.map((branch, index) => [branch.id, index])) });
      for (const id of ids) {
        let groups = this.groupsByBranch.get(id);
        if (!groups) this.groupsByBranch.set(id, groups = []);
        groups.push(fork);
      }
    }
    for (const id of Object.keys(this.state.positions)) {
      if (!this.workspaces.has(id)) {
        delete this.state.positions[id];
        delete this.state.spaceViews?.[id];
      }
    }
    if (!this.hasSpace) {
      this.state.workspaceId = this.spaceOrder[Math.min(workspaceIndex, this.spaceOrder.length - 1)]?.id ?? "";
    }
    if (this.hasSpace) this.selectWorkspace(this.state.workspaceId);
  }

  private indexTurn(turn: Turn): void {
    this.turns.set(turn.id, turn);
    let depths = this.byDepth.get(turn.branchId);
    if (!depths) this.byDepth.set(turn.branchId, depths = new Map());
    depths.set(turn.depth, turn);
  }

  update(changes: SnapshotUpdate): void {
    for (const branch of changes.branches) {
      const peers = this.workspaceBranches(branch.workspaceId);
      peers[peers.indexOf(this.branches.get(branch.id)!)] = branch;
      for (const fork of this.groupsByBranch.get(branch.id) ?? []) {
        const rail = this.rails.get(fork)!;
        const slot = rail.slots.get(branch.id);
        if (slot !== undefined) rail.branches[slot] = branch;
      }
      this.branches.set(branch.id, branch);
    }
    for (const turn of changes.turns) {
      this.indexTurn(turn);
      this.trails.delete(turn.branchId);
    }
  }

  get hasSpace(): boolean {
    return this.workspaces.has(this.state.workspaceId);
  }

  get workspace(): Workspace {
    return this.workspaces.get(this.state.workspaceId)!;
  }

  get position(): Position {
    return this.state.positions[this.state.workspaceId];
  }

  get turn(): Turn {
    return this.turns.get(this.position.turnId)!;
  }

  get branch(): Branch {
    return this.branches.get(this.position.branchId)!;
  }

  tasks(): readonly Workspace[] {
    return this.spaceOrder;
  }

  checkpoint(id: string): Turn | undefined {
    return this.turns.get(id);
  }

  workspaceBranches(workspaceId = this.state.workspaceId): Branch[] {
    return this.branchesBySpace.get(workspaceId) ?? [];
  }

  get offset(): number {
    return this.state.offsets[this.turn.id] ?? 0;
  }

  scroll(next: number): void {
    this.state.offsets[this.turn.id] = Math.max(0, next);
  }

  selectWorkspace(id: string): void {
    const workspace = this.workspaces.get(id);
    if (!workspace) return;
    this.state.workspaceId = id;
    const existing = this.state.positions[id];
    const previous = existing && this.branches.get(existing.branchId);
    const saved = existing && this.turns.get(existing.turnId);
    if (previous?.path && previous.workspaceId === id && saved && this.atDepth(previous, saved.depth).id === saved.id) {
      existing.forkTurnId = this.family(existing.branchId, this.turn.depth, existing.forkTurnId);
      return;
    }
    const branch = this.branches.get(workspace.mainBranchId)!;
    const peers = this.workspaceBranches(id);
    let parent = previous?.fromBranchId ? this.branches.get(previous.fromBranchId) : undefined;
    while (parent && !parent.path && parent.fromBranchId) parent = this.branches.get(parent.fromBranchId);
    const sibling = previous && peers.find(item => item.path && item.fromBranchId === previous.fromBranchId &&
      item.forkTurnId === previous.forkTurnId);
    const available = (parent?.path ? parent : sibling) ?? (branch.path ? branch : peers.find(item => item.path)) ?? branch;
    const tip = this.turns.get(available.tipId)!;
    this.state.positions[id] = {
      branchId: available.id, turnId: tip.id, depth: tip.depth, forkTurnId: this.family(available.id, tip.depth, null),
    };
  }

  shiftWorkspace(delta: number): void {
    const index = this.spaceIndex.get(this.state.workspaceId);
    if (index === undefined) return;
    const count = this.spaceOrder.length;
    this.selectWorkspace(this.spaceOrder[(index + delta + count) % count].id);
  }

  private family(branchId: string, depth: number, preferred: string | null): string | null {
    const groups = this.groupsByBranch.get(branchId) ?? [];
    if (preferred && groups.includes(preferred) && this.turns.get(preferred)!.depth <= depth) return preferred;
    let best: string | null = null;
    for (const group of groups) {
      const z = this.turns.get(group)!.depth;
      if (z <= depth && (!best || this.turns.get(best)!.depth < z)) best = group;
    }
    return best;
  }

  private atDepth(branch: Branch, depth: number): Turn {
    const wanted = Math.max(0, Math.min(depth, this.turns.get(branch.tipId)!.depth));
    let current = branch;
    for (;;) {
      const turn = this.byDepth.get(current.id)?.get(wanted);
      if (turn) return turn;
      const fork = this.turns.get(current.forkTurnId)!;
      if (wanted === fork.depth) return fork;
      current = this.branches.get(fork.branchId)!;
    }
  }

  previous(turn = this.turn): Turn | undefined {
    return turn.parentId ? this.turns.get(turn.parentId) : undefined;
  }

  trail(): Turn[] {
    const branch = this.branch;
    const cached = this.trails.get(branch.id);
    if (cached) return cached;
    const trail: Turn[] = [];
    for (let turn = this.turns.get(branch.tipId); turn; turn = this.previous(turn)) trail.push(turn);
    trail.reverse();
    this.trails.set(branch.id, trail);
    if (this.trails.size > 16) this.trails.delete(this.trails.keys().next().value!);
    return trail;
  }

  selectCheckpoint(turn: Turn, keepDepth = false): void {
    if (this.atDepth(this.branch, turn.depth).id !== turn.id) return;
    this.position.turnId = turn.id;
    if (!keepDepth) this.position.depth = turn.depth;
    this.position.forkTurnId = this.family(this.branch.id, this.position.depth, this.position.forkTurnId);
  }

  next(turn = this.turn): Turn | undefined {
    if (this.turns.get(this.branch.tipId)!.depth <= turn.depth) return undefined;
    const alongBranch = this.atDepth(this.branch, turn.depth + 1);
    const remembered = this.turns.get(this.state.lastChild[turn.id]);
    return remembered?.id === alongBranch.id ? remembered : alongBranch;
  }

  z(delta: -1 | 1): void {
    const current = this.turn;
    const target = delta < 0 ? this.previous() : this.next();
    if (!target) return;
    const [parent, child] = delta < 0 ? [target, current] : [current, target];
    this.state.lastChild[parent.id] = child.id;
    this.position.turnId = target.id;
    this.position.depth = target.depth;
    this.position.forkTurnId = this.family(this.branch.id, target.depth, this.position.forkTurnId);
  }

  rail(): Branch[] {
    const fork = this.position.forkTurnId;
    return (fork && this.rails.get(fork)?.branches) || (this.branch.path ? [this.branch] : []);
  }

  sibling(delta: -1 | 1): { branch: Branch; turn: Turn } | undefined {
    const fork = this.position.forkTurnId;
    const rail = fork ? this.rails.get(fork) : undefined;
    if (!rail) return;
    const index = rail.slots.get(this.branch.id) ?? -1;
    const branch = rail.branches[index + delta];
    return branch ? { branch, turn: this.atDepth(branch, this.position.depth) } : undefined;
  }

  x(delta: -1 | 1): boolean {
    const target = this.sibling(delta);
    if (!target) return false;
    this.position.branchId = target.branch.id;
    this.position.turnId = target.turn.id;
    return true;
  }

  selectBranch(id: string, showTip = false, keepDepth = false): void {
    const branch = this.branches.get(id);
    if (!branch || !branch.path) return;
    const turn = keepDepth ? this.atDepth(branch, this.position.depth)
      : this.turns.get(showTip ? branch.tipId : branch.forkTurnId)!;
    const depth = keepDepth ? this.position.depth : turn.depth;
    this.state.workspaceId = branch.workspaceId;
    this.state.positions[branch.workspaceId] = {
      branchId: branch.id, turnId: turn.id, depth,
      forkTurnId: this.family(branch.id, depth, showTip ? this.position?.forkTurnId : branch.forkTurnId),
    };
  }
}
