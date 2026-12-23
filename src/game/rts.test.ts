import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadRTSCoreFromIndexHtml() {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'index.html should contain an inline <script> block');

  const sandbox: Record<string, unknown> = {
    module: { exports: {} },
    Math,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    isNaN,
    parseInt,
    parseFloat,
    URL,
    console
  };
  vm.runInNewContext(scriptMatch[1], sandbox);
  const core = (sandbox.module as { exports: Record<string, any> }).exports;
  assert.ok(core && typeof core.createInitialWorld === 'function', 'RTSCore should export game functions');
  return core;
}

const RTSCore = loadRTSCoreFromIndexHtml();

test('initial world spawns opposite AI faction, 1 Nexus, 2 Miners, 150 resources, and 4 resource piles per base', () => {
  const wTech = RTSCore.createInitialWorld('tech', 'easy');
  assert.equal(wTech.playerFaction, 'tech');
  assert.equal(wTech.enemyFaction, 'bio');
  assert.equal(wTech.resources.player, 150);
  assert.equal(RTSCore.countTeamRole(wTech, 'player', 'building', 'nexus', false), 1);
  assert.equal(RTSCore.countTeamRole(wTech, 'player', 'unit', 'miner', false), 2);
  assert.equal(RTSCore.countTeamRole(wTech, 'enemy', 'building', 'nexus', false), 1);
  assert.equal(RTSCore.countTeamRole(wTech, 'enemy', 'unit', 'miner', false), 2);
  assert.equal(wTech.nodes.filter((n: any) => n.ownerTeam === 'player').length, 4);
  assert.equal(wTech.nodes.filter((n: any) => n.ownerTeam === 'enemy').length, 4);

  const wBio = RTSCore.createInitialWorld('bio', 'hard');
  assert.equal(wBio.playerFaction, 'bio');
  assert.equal(wBio.enemyFaction, 'tech');
});

test('drag-select priority favors buildings over units when box touches both', () => {
  const entities = [
    { id: 1, kind: 'building', team: 'player', x: 100, y: 100, radius: 40, dead: false },
    { id: 2, kind: 'unit', team: 'player', x: 130, y: 110, radius: 12, dead: false },
    { id: 3, kind: 'unit', team: 'player', x: 260, y: 110, radius: 12, dead: false },
    { id: 4, kind: 'building', team: 'enemy', x: 110, y: 110, radius: 40, dead: false }
  ];

  // Box touches both player building (id 1) and player unit (id 2) -> only building selected
  const both = Array.from(RTSCore.computeBoxSelection(entities, 'player', { x1: 50, y1: 50, x2: 180, y2: 180 }));
  assert.deepEqual(both, [1]);

  // Box touches only player unit (id 3) -> unit selected
  const unitOnly = Array.from(RTSCore.computeBoxSelection(entities, 'player', { x1: 230, y1: 80, x2: 290, y2: 140 }));
  assert.deepEqual(unitOnly, [3]);
});

test('spread formation offsets separate units cleanly', () => {
  const offsets = RTSCore.computeFormationOffsets(4, 30);
  assert.equal(offsets.length, 4);
  for (let i = 0; i < offsets.length; i++) {
    for (let j = i + 1; j < offsets.length; j++) {
      const d = Math.hypot(offsets[i].x - offsets[j].x, offsets[i].y - offsets[j].y);
      assert.ok(d >= 29, 'formation units must be separated');
    }
  }
});

test('difficulty modifiers enforce Easy/Medium/Hard scaling and Hard +35% income', () => {
  const easy = RTSCore.DIFFICULTY_CONFIG.easy;
  const med = RTSCore.DIFFICULTY_CONFIG.medium;
  const hard = RTSCore.DIFFICULTY_CONFIG.hard;

  assert.equal(easy.incomeMult, 1.0);
  assert.equal(med.incomeMult, 1.0);
  assert.equal(hard.incomeMult, 1.35);
  assert.equal(easy.canExpand, false);
  assert.equal(med.canExpand, true);
  assert.equal(hard.canExpand, true);
  assert.ok(med.visionRange >= easy.visionRange * 2, 'Medium AI should have extended vision');
  assert.ok(hard.visionRange >= easy.visionRange * 2, 'Hard AI should have extended vision');
});

test('miners automatically harvest and Hard AI earns +50% more per trip', () => {
  const wEasy = RTSCore.createInitialWorld('tech', 'easy');
  const wHard = RTSCore.createInitialWorld('tech', 'hard');

  for (let step = 0; step < 300; step++) {
    RTSCore.stepSimulation(wEasy, 0.05);
    RTSCore.stepSimulation(wHard, 0.05);
  }

  assert.ok(wEasy.totalMined.player > 0, 'Player miners should auto-harvest resources');
  assert.ok(wHard.totalMined.enemy > wEasy.totalMined.enemy, 'Hard AI should mine more than Easy AI');
});

test('always 4 resource piles per base and harvesters auto-spread at most 2 per patch across local cluster', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');

  // Spawn 4 additional miners (6 total harvesting simultaneously across 4 base piles)
  for (let i = 0; i < 4; i++) {
    const m = w.spawnUnit('player', 'tech', 'miner', nexus.x - 40 + i * 16, nexus.y + 40, w.upgrades.player);
    m.order = 'harvest';
  }

  // Run simulation and verify 4 piles + <= 2 miners per patch invariant on every step
  for (let step = 0; step < 320; step++) {
    RTSCore.stepSimulation(w, 0.05);
    const activePlayerNodes = w.nodes.filter((n: any) => n.ownerTeam === 'player' && n.amount > 0);
    assert.equal(activePlayerNodes.length, 4, 'Must always maintain 4 active resource piles for player');
    const activeMinedMap = RTSCore.getTeamActiveMineNodeIds(w, 'player', -1);
    for (const cnt of activeMinedMap.values()) {
      assert.ok(cnt <= RTSCore.HARVESTER_MAX_PER_PATCH, `At most 2 harvesters may mine a single patch (got ${cnt})`);
    }
  }

  const finalActiveMap = RTSCore.getTeamActiveMineNodeIds(w, 'player', -1);
  assert.ok(finalActiveMap.size >= 3 && finalActiveMap.size <= 4, `6 harvesters should spread across local patches instead of clumping on 1-2 (got ${finalActiveMap.size} active patches)`);
  const counts = Array.from(finalActiveMap.values()) as number[];
  assert.ok(counts.every((c: number) => c >= 1 && c <= 2), `Every active patch holds 1-2 harvesters (got ${counts.join(',')})`);

  // Force a pile to nearly empty and verify it replenishes so 4 active piles remain
  const firstPile = w.nodes.find((n: any) => n.ownerTeam === 'player');
  firstPile.amount = 10;
  for (let step = 0; step < 200; step++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(w.nodes.filter((n: any) => n.ownerTeam === 'player' && n.amount > 0).length, 4);
});

test('Nexus enforces miner cap 6 and builder cap 1, and builder constructs buildings with progress', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 2000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');

  // Queue 4 miners (2 starting + 4 = 6 cap)
  for (let i = 0; i < 4; i++) {
    const r = RTSCore.queueUnitTraining(w, nexus, 'miner');
    assert.equal(r.ok, true);
  }
  // Finish training those 4 miners
  for (let i = 0; i < 500; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(RTSCore.countTeamRole(w, 'player', 'unit', 'miner', true), 6);
  // 7th miner blocked
  const overCap = RTSCore.queueUnitTraining(w, nexus, 'miner');
  assert.equal(overCap.ok, false);

  // Train 1 builder, 2nd blocked
  assert.equal(RTSCore.queueUnitTraining(w, nexus, 'builder').ok, true);
  assert.equal(RTSCore.queueUnitTraining(w, nexus, 'builder').ok, false);
  for (let i = 0; i < 160; i++) RTSCore.stepSimulation(w, 0.05);

  const builder = w.entities.find((e: any) => e.team === 'player' && e.role === 'builder');
  assert.ok(builder, 'Builder should spawn');

  // Construct military building
  const buildRes = RTSCore.startBuildingConstruction(w, builder, 'military');
  assert.equal(buildRes.ok, true);
  assert.equal(buildRes.site.built, false);
  assert.equal(buildRes.site.buildProgress, 0);

  // Step until built
  for (let i = 0; i < 300; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(buildRes.site.built, true);
  assert.equal(buildRes.site.buildProgress, 1);
});

test('production rally point dispatches newly trained units toward the rally flag', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 1000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const mil = w.spawnBuilding('player', 'tech', 'military', nexus.x + 120, nexus.y - 80, true);

  assert.equal(RTSCore.setBuildingRallyPoint([mil], 950, 720), 1);
  assert.equal(mil.rallyX, 950);
  assert.equal(mil.rallyY, 720);

  assert.equal(RTSCore.queueUnitTraining(w, mil, 'infantry').ok, true);
  for (let i = 0; i < 130; i++) RTSCore.stepSimulation(w, 0.05);

  const inf = w.entities.find((e: any) => e.team === 'player' && e.role === 'infantry');
  assert.ok(inf, 'Infantry should finish training');
  assert.equal(inf.order, 'attackMove', 'Combat units rallied from military building should attack-move to rally point');
  assert.ok(Math.hypot(inf.targetX - 950, inf.targetY - 720) < 35, 'Unit target should match rally point');
});

test('camera zoom clamps cleanly and anchors the focal world point', () => {
  const startCam = { x: 200, y: 300, zoom: 1.0 };
  const zoomedIn = RTSCore.computeZoomCamera(startCam, 1.5, 400, 300, 800, 600);
  assert.equal(zoomedIn.zoom, 1.5);
  // Focal world point before zoom: (200 + 400/1, 300 + 300/1) = (600, 600)
  // Focal world point after zoom: (zoomedIn.x + 400/1.5, zoomedIn.y + 300/1.5)
  assert.ok(Math.abs((zoomedIn.x + 400 / 1.5) - 600) < 0.01);
  assert.ok(Math.abs((zoomedIn.y + 300 / 1.5) - 600) < 0.01);

  const clampedMin = RTSCore.computeZoomCamera(startCam, 0.1, 400, 300, 800, 600);
  assert.equal(clampedMin.zoom, 0.55);

  const clampedMax = RTSCore.computeZoomCamera(startCam, 5.0, 400, 300, 800, 600);
  assert.equal(clampedMax.zoom, 1.85);
});

test('Tech and Bio upgrades apply faction-specific boosts and Bio Bruiser Dash lunges forward', () => {
  // Tech upgrades
  const tInfBase = RTSCore.getUnitEffectiveStats('tech', 'infantry', { infantry: false, bruiser: false, sniper: false });
  const tInfUpg = RTSCore.getUnitEffectiveStats('tech', 'infantry', { infantry: true, bruiser: false, sniper: false });
  assert.ok(tInfUpg.cooldown < tInfBase.cooldown, 'Tech Infantry upgrade boosts attack speed');

  const tBruBase = RTSCore.getUnitEffectiveStats('tech', 'bruiser', { infantry: false, bruiser: false, sniper: false });
  const tBruUpg = RTSCore.getUnitEffectiveStats('tech', 'bruiser', { infantry: false, bruiser: true, sniper: false });
  assert.ok(tBruUpg.maxHp > tBruBase.maxHp, 'Tech Bruiser upgrade boosts Max HP');

  const tSniBase = RTSCore.getUnitEffectiveStats('tech', 'sniper', { infantry: false, bruiser: false, sniper: false });
  const tSniUpg = RTSCore.getUnitEffectiveStats('tech', 'sniper', { infantry: false, bruiser: false, sniper: true });
  assert.ok(tSniUpg.range > tSniBase.range, 'Tech Sniper upgrade boosts Attack Range');

  // Bio upgrades
  const bInfBase = RTSCore.getUnitEffectiveStats('bio', 'infantry', { infantry: false, bruiser: false, sniper: false });
  const bInfUpg = RTSCore.getUnitEffectiveStats('bio', 'infantry', { infantry: true, bruiser: false, sniper: false });
  assert.ok(bInfUpg.speed > bInfBase.speed && bInfUpg.cooldown < bInfBase.cooldown, 'Bio Infantry upgrade boosts move and attack speed');

  const bBruBase = RTSCore.getUnitEffectiveStats('bio', 'bruiser', { infantry: false, bruiser: false, sniper: false });
  const bBruUpg = RTSCore.getUnitEffectiveStats('bio', 'bruiser', { infantry: false, bruiser: true, sniper: false });
  assert.equal(bBruBase.canDash, false);
  assert.equal(bBruUpg.canDash, true);

  const bSniBase = RTSCore.getUnitEffectiveStats('bio', 'sniper', { infantry: false, bruiser: false, sniper: false });
  const bSniUpg = RTSCore.getUnitEffectiveStats('bio', 'sniper', { infantry: false, bruiser: false, sniper: true });
  assert.ok(bSniUpg.range > bSniBase.range, 'Bio Sniper upgrade boosts Attack Range');

  // Bio Bruiser Dash execution moves unit rapidly forward
  const wBio = RTSCore.createInitialWorld('bio', 'easy');
  const bruiser = wBio.spawnUnit('player', 'bio', 'bruiser', 600, 600, wBio.upgrades.bio);
  assert.equal(RTSCore.triggerBioBruiserDash(wBio, [bruiser]), 0, 'Cannot dash before upgrade');

  RTSCore.applyUpgradeToTeam(wBio, 'player', 'bruiser');
  assert.equal(bruiser.canDash, true);
  assert.equal(RTSCore.triggerBioBruiserDash(wBio, [bruiser]), 1, 'Dashes once unlocked');
  const startX = bruiser.x;
  const startY = bruiser.y;
  for (let i = 0; i < 6; i++) RTSCore.stepSimulation(wBio, 0.05);
  assert.ok(Math.hypot(bruiser.x - startX, bruiser.y - startY) > 100, 'Dash should lunge Bruiser forward rapidly');
});

test('victory and defeat conditions trigger when enemy or player Nexus is destroyed', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  assert.equal(RTSCore.checkVictoryCondition(w.entities), null);

  const enemyNexus = w.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  enemyNexus.dead = true;
  assert.equal(RTSCore.checkVictoryCondition(w.entities), 'victory');

  enemyNexus.dead = false;
  const playerNexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  playerNexus.dead = true;
  assert.equal(RTSCore.checkVictoryCondition(w.entities), 'defeat');
});

test('Tech units and buildings have regenerating shields that absorb damage first and recharge after 4s out of combat', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const trooper = w.spawnUnit('player', 'tech', 'infantry', 500, 500, w.upgrades.player);
  const bioSwarmer = w.spawnUnit('enemy', 'bio', 'infantry', 1500, 1500, w.upgrades.enemy);

  assert.ok(nexus.maxShield > 0 && nexus.shield === nexus.maxShield, 'Tech Nexus starts with full shield');
  assert.ok(trooper.maxShield > 0 && trooper.shield === trooper.maxShield, 'Tech unit starts with full shield');
  assert.equal(bioSwarmer.maxShield, 0, 'Bio units have no shield');

  // Hit trooper for less than shield -> HP untouched, shield drops
  const initHp = trooper.hp;
  const initSh = trooper.shield;
  RTSCore.applyDamage(w, trooper, 15, null, {});
  assert.equal(trooper.hp, initHp, 'Shield absorbs damage before HP');
  assert.equal(trooper.shield, initSh - 15);

  // Overflow hit -> shield drops to 0, remainder damages HP
  RTSCore.applyDamage(w, trooper, initSh, null, {});
  assert.equal(trooper.shield, 0);
  assert.equal(trooper.hp, initHp - 15, 'Overflow damage carries into HP');

  // For 3.8s out of combat (< 4.0s delay), shield must NOT recharge yet
  for (let i = 0; i < 76; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(trooper.shield, 0, 'Shield must wait 4 seconds out of combat before recharging');

  // After crossing 4.0s out of combat, shield regenerates
  for (let i = 0; i < 30; i++) RTSCore.stepSimulation(w, 0.05);
  assert.ok(trooper.shield > 0, 'Shield recharges after 4 seconds out of combat');
});

test('Tech Shield Booster rapidly recharges nearby Tech shields even while taking damage', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 1000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const booster = w.spawnBuilding('player', 'tech', 'shieldBooster', nexus.x + 110, nexus.y - 60, true);

  // Near Tech unit inside aura & far Tech unit outside aura
  const nearUnit = w.spawnUnit('player', 'tech', 'bruiser', booster.x + 60, booster.y, w.upgrades.player);
  const farUnit = w.spawnUnit('player', 'tech', 'bruiser', booster.x + 420, booster.y, w.upgrades.player);

  // Damage both units' shields and keep them under periodic fire (< 4s delay)
  RTSCore.applyDamage(w, nearUnit, 60, null, {});
  RTSCore.applyDamage(w, farUnit, 60, null, {});
  const startNearShield = nearUnit.shield;
  const startFarShield = farUnit.shield;

  for (let step = 0; step < 30; step++) {
    // Apply continuous light chip damage every 0.25s to keep both "in combat"
    if (step % 5 === 0) {
      RTSCore.applyDamage(w, nearUnit, 2, null, {});
      RTSCore.applyDamage(w, farUnit, 2, null, {});
    }
    RTSCore.stepSimulation(w, 0.05);
  }

  assert.ok(nearUnit.shield > startNearShield + 20, 'Shield Booster rapidly recharges nearby Tech unit even while taking damage');
  assert.ok(farUnit.shield < startFarShield, 'Out-of-range Tech unit does not recharge while taking damage');
});

test('Bio-Turret is stationary and automatically fires rapid acid spines at nearby enemies', () => {
  const w = RTSCore.createInitialWorld('bio', 'easy');
  const turret = w.spawnBuilding('player', 'bio', 'bioTurret', 800, 800, true);
  const enemy = w.spawnUnit('enemy', 'tech', 'infantry', 960, 800, w.upgrades.enemy);
  enemy.order = 'hold';
  const startEnemyTotal = enemy.hp + enemy.shield;

  for (let i = 0; i < 45; i++) RTSCore.stepSimulation(w, 0.05);

  assert.equal(turret.x, 800);
  assert.equal(turret.y, 800);
  assert.ok(enemy.dead || (enemy.hp + enemy.shield) < startEnemyTotal - 30, 'Bio-Turret should fire rapid acid spines and damage enemies in range');
});

test('custom building placement validates obstacles/overlaps and builds at confirmed coordinates', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 1000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const builder = w.spawnUnit('player', 'tech', 'builder', nexus.x + 80, nexus.y - 40, w.upgrades.player);

  // Overlapping Nexus is invalid
  const badOverNexus = RTSCore.validateBuildPlacement(w, nexus.x, nexus.y, 26);
  assert.equal(badOverNexus.ok, false);

  // Overlapping central obstacle is invalid
  const centerRock = RTSCore.OBSTACLES[0];
  const badOverRock = RTSCore.validateBuildPlacement(w, centerRock.x, centerRock.y, 26);
  assert.equal(badOverRock.ok, false);

  // Open coordinate succeeds and places construction site at exact chosen spot
  const targetX = nexus.x + 170;
  const targetY = nexus.y - 120;
  assert.equal(RTSCore.validateBuildPlacement(w, targetX, targetY, 26).ok, true);

  const builtRes = RTSCore.startBuildingConstruction(w, builder, 'shieldBooster', targetX, targetY);
  assert.equal(builtRes.ok, true);
  assert.equal(builtRes.site.x, targetX);
  assert.equal(builtRes.site.y, targetY);
  assert.equal(builtRes.site.role, 'shieldBooster');
});

test('enemy AI builds Bio-Turrets when playing Bio and Shield Boosters when playing Tech', () => {
  // Player plays Tech -> Enemy AI plays Bio -> Enemy AI builds Bio-Turret
  const wAiBio = RTSCore.createInitialWorld('tech', 'hard');
  wAiBio.resources.enemy = 1500;
  for (let i = 0; i < 950; i++) RTSCore.stepSimulation(wAiBio, 0.05);
  const enemyTurrets = wAiBio.entities.filter((e: any) => !e.dead && e.team === 'enemy' && e.role === 'bioTurret');
  assert.ok(enemyTurrets.length >= 1, 'Enemy Bio AI should construct at least one Bio-Turret near its base');

  // Player plays Bio -> Enemy AI plays Tech -> Enemy AI builds Shield Booster
  const wAiTech = RTSCore.createInitialWorld('bio', 'hard');
  wAiTech.resources.enemy = 1500;
  for (let i = 0; i < 950; i++) RTSCore.stepSimulation(wAiTech, 0.05);
  const enemyBoosters = wAiTech.entities.filter((e: any) => !e.dead && e.team === 'enemy' && e.role === 'shieldBooster');
  assert.ok(enemyBoosters.length >= 1, 'Enemy Tech AI should construct at least one Shield Booster near its base');
});

test('Axiom and Chitin faction, building, and unit names match original naming scheme', () => {
  const axiom = RTSCore.FACTION_CONFIG.tech;
  assert.equal(axiom.name, 'Axiom');
  assert.equal(axiom.buildingNames.nexus, 'Command Core');
  assert.equal(axiom.buildingNames.military, 'War Fab');
  assert.equal(axiom.buildingNames.upgrade, 'Research Bay');
  assert.equal(axiom.buildingNames.shieldBooster, 'Aegis Pylon');
  assert.equal(axiom.unitNames.miner, 'Drone');
  assert.equal(axiom.unitNames.builder, 'Engineer');
  assert.equal(axiom.unitNames.infantry, 'Trooper');
  assert.equal(axiom.unitNames.bruiser, 'Vanguard');
  assert.equal(axiom.unitNames.sniper, 'Railshot');

  const chitin = RTSCore.FACTION_CONFIG.bio;
  assert.equal(chitin.name, 'Chitin');
  assert.equal(chitin.buildingNames.nexus, 'Brood Heart');
  assert.equal(chitin.buildingNames.military, 'Marrow Pit');
  assert.equal(chitin.buildingNames.upgrade, 'Gene Vat');
  assert.equal(chitin.buildingNames.bioTurret, 'Spine Stalk');
  assert.equal(chitin.unitNames.miner, 'Scavenger');
  assert.equal(chitin.unitNames.builder, 'Weaver');
  assert.equal(chitin.unitNames.infantry, 'Skitterer');
  assert.equal(chitin.unitNames.bruiser, 'Juggernaut');
  assert.equal(chitin.unitNames.sniper, 'Venomspitter');
});

test('pixel-art sprite frame selector switches between Idle (0), Move A/B (1/2), Attack/Work (3), and carrying/dash variants', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  const trooper = w.spawnUnit('player', 'tech', 'infantry', 500, 500, w.upgrades.player);

  // Idle when stationary
  const idleAnim = RTSCore.selectUnitSpriteFrame(trooper);
  assert.equal(idleAnim.frame, 0);
  assert.equal(idleAnim.variant, 'default');

  // Moving alternates Move A (1) and Move B (2) as walkPhase advances
  trooper.order = 'move';
  trooper.targetX = 800;
  trooper.targetY = 500;
  const seenMoveFrames = new Set<number>();
  for (let i = 0; i < 20; i++) {
    RTSCore.stepSimulation(w, 0.05);
    const res = RTSCore.selectUnitSpriteFrame(trooper);
    seenMoveFrames.add(res.frame);
  }
  assert.ok(seenMoveFrames.has(1) && seenMoveFrames.has(2), 'Moving unit should alternate Move A (1) and Move B (2)');

  // Attack pose triggers frame 3
  trooper.attackAnim = 0.15;
  assert.equal(RTSCore.selectUnitSpriteFrame(trooper).frame, 3);

  // Drone / Scavenger carrying triggers 'full' variant, mining triggers frame 3
  const drone = w.spawnUnit('player', 'tech', 'miner', 400, 400, w.upgrades.player);
  drone.harvestState = 'mining';
  const mineAnim = RTSCore.selectUnitSpriteFrame(drone);
  assert.equal(mineAnim.frame, 3);
  assert.equal(mineAnim.variant, 'default');
  drone.harvestState = 'toNexus';
  drone.carrying = 15;
  drone.vx = 50;
  const carryAnim = RTSCore.selectUnitSpriteFrame(drone);
  assert.equal(carryAnim.variant, 'full');
  assert.ok(carryAnim.frame === 1 || carryAnim.frame === 2);

  // Chitin Juggernaut during Dash uses 'dash' variant
  const jugg = w.spawnUnit('player', 'bio', 'bruiser', 600, 600, { infantry: false, bruiser: true, sniper: false });
  jugg.dashTimer = 0.2;
  const dashAnim = RTSCore.selectUnitSpriteFrame(jugg);
  assert.equal(dashAnim.variant, 'dash');
  assert.ok(dashAnim.frame === 1 || dashAnim.frame === 2);
});

test('expanded map has 4 distinct resource clusters, buildable expansion bases raise miner cap, and miners drop off at closest base', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  const clusterIds = new Set(w.nodes.map((n: any) => n.clusterId));
  assert.equal(clusterIds.size, 4, 'Map must contain 4 distinct resource clusters');
  assert.equal(w.nodes.length, 16, 'Each of the 4 clusters should have 4 resource piles');
  assert.equal(w.nodes.filter((n: any) => n.ownerTeam === 'neutral').length, 8, 'Two neutral expansion clusters (8 nodes)');
  assert.equal(RTSCore.getTeamMinerCap(w, 'player'), 6, '1 base starts with 6 miner cap');

  // Build a 2nd Command Core at Northwest Expansion via Builder
  w.resources.player = 1000;
  const expSite = RTSCore.EXPANSION_SITES[0];
  const builder = w.spawnUnit('player', 'tech', 'builder', expSite.x + 60, expSite.y + 40, w.upgrades.player);
  const res = RTSCore.startBuildingConstruction(w, builder, 'nexus', expSite.x, expSite.y);
  assert.equal(res.ok, true, 'Builder should be able to construct an expansion Command Core');
  assert.equal(res.site.role, 'nexus');

  // Step until expansion Command Core finishes building
  for (let i = 0; i < 360; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(res.site.built, true);
  assert.equal(RTSCore.getTeamMinerCap(w, 'player'), 12, '2 built bases must allow up to 12 miners (6 per base)');

  // Spawn a Drone at the 2nd base and verify it mines from cluster 2 (nearest) and drops off at 2nd base
  const expDrone = w.spawnUnit('player', 'tech', 'miner', expSite.x - 40, expSite.y - 30, w.upgrades.player);
  expDrone.order = 'harvest';
  const beforeMined = w.totalMined.player;
  for (let i = 0; i < 120; i++) RTSCore.stepSimulation(w, 0.05);
  const assignedNode = w.nodes.find((n: any) => n.id === expDrone.harvestNodeId);
  assert.ok(assignedNode && assignedNode.clusterId === expSite.clusterId, 'Expansion miner must harvest from nearest expansion cluster');
  assert.ok(Math.hypot(expDrone.x - expSite.x, expDrone.y - expSite.y) < 350, 'Expansion miner stays near expansion base instead of walking across the map');
  assert.ok(w.totalMined.player > beforeMined, 'Expansion miner delivers resources to nearest Command Core');
});

test('global 40-unit supply cap counts all player units and blocks training with clear message at 40/40', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 5000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const warFab = w.spawnBuilding('player', 'tech', 'military', nexus.x + 130, nexus.y - 90, true);

  // Starting world has 2 Drones. Add 1 Engineer + 37 combat units => 40 total units!
  w.spawnUnit('player', 'tech', 'builder', nexus.x + 40, nexus.y, w.upgrades.player);
  for (let i = 0; i < 37; i++) {
    w.spawnUnit('player', 'tech', 'infantry', nexus.x + 180 + (i % 8) * 20, nexus.y - 120 - Math.floor(i / 8) * 20, w.upgrades.player);
  }

  assert.equal(RTSCore.countTeamTotalUnits(w, 'player', false), 40);
  const tryMil = RTSCore.queueUnitTraining(w, warFab, 'infantry');
  assert.equal(tryMil.ok, false);
  assert.equal(tryMil.reason, 'Unit Cap Reached (40/40)');

  const tryMiner = RTSCore.queueUnitTraining(w, nexus, 'miner');
  assert.equal(tryMiner.ok, false);
  assert.equal(tryMiner.reason, 'Unit Cap Reached (40/40)');
});

test('Medium and Hard Enemy AI expand to neutral site, research upgrades early, while Easy AI does not expand', () => {
  // Hard AI expands to a 2nd base and researches upgrades early
  const wHard = RTSCore.createInitialWorld('tech', 'hard');
  wHard.resources.enemy = 1800;
  for (let i = 0; i < 1600; i++) RTSCore.stepSimulation(wHard, 0.05);
  const hardEnemyBases = wHard.entities.filter((e: any) => !e.dead && e.team === 'enemy' && e.role === 'nexus');
  const hardUpgCount = Number(wHard.upgrades.enemy.infantry) + Number(wHard.upgrades.enemy.bruiser) + Number(wHard.upgrades.enemy.sniper);
  assert.ok(hardEnemyBases.length >= 2, 'Hard AI should claim an empty expansion site with a 2nd base');
  assert.ok(hardUpgCount >= 1, 'Hard AI should build Upgrade Bay early and complete unit upgrades');

  // Medium AI also expands to a 2nd base when it has extra resources
  const wMed = RTSCore.createInitialWorld('bio', 'medium');
  wMed.resources.enemy = 1800;
  for (let i = 0; i < 1800; i++) RTSCore.stepSimulation(wMed, 0.05);
  const medEnemyBases = wMed.entities.filter((e: any) => !e.dead && e.team === 'enemy' && e.role === 'nexus');
  assert.ok(medEnemyBases.length >= 2, 'Medium AI should expand to a 2nd base once it banks resources');

  // Easy AI does NOT expand
  const wEasy = RTSCore.createInitialWorld('tech', 'easy');
  wEasy.resources.enemy = 1800;
  for (let i = 0; i < 1200; i++) RTSCore.stepSimulation(wEasy, 0.05);
  const easyEnemyBases = wEasy.entities.filter((e: any) => !e.dead && e.team === 'enemy' && e.role === 'nexus');
  assert.equal(easyEnemyBases.length, 1, 'Easy AI should stay on 1 base without expanding');
});

test('Enemy AI counter-builds player army, focus-fires damaged units, dashes at Snipers, and defends attacked bases', () => {
  // 1. Counter-building: Player masses Infantry -> Medium/Hard AI picks Bruiser
  const wInf = RTSCore.createInitialWorld('tech', 'medium');
  for (let i = 0; i < 5; i++) wInf.spawnUnit('player', 'tech', 'infantry', 500 + i * 20, 1400, wInf.upgrades.player);
  assert.equal(RTSCore.chooseAiProductionRole(wInf), 'bruiser', 'AI should counter mass Infantry with Bruisers');

  // 2. Counter-building: Player masses Bruisers -> Medium/Hard AI picks Sniper
  const wBru = RTSCore.createInitialWorld('tech', 'hard');
  for (let i = 0; i < 4; i++) wBru.spawnUnit('player', 'tech', 'bruiser', 500 + i * 30, 1400, wBru.upgrades.player);
  assert.equal(RTSCore.chooseAiProductionRole(wBru), 'sniper', 'AI should counter mass Bruisers with Snipers');

  // 3. Tactical Focus Fire: prefers already-damaged unit over healthy closer unit
  const wFocus = RTSCore.createInitialWorld('tech', 'hard');
  const aiUnit = wFocus.spawnUnit('enemy', 'bio', 'sniper', 1200, 900, wFocus.upgrades.enemy);
  const healthy = wFocus.spawnUnit('player', 'tech', 'infantry', 1320, 900, wFocus.upgrades.player);
  const damaged = wFocus.spawnUnit('player', 'tech', 'infantry', 1350, 900, wFocus.upgrades.player);
  damaged.shield = 0;
  damaged.hp = 18;
  const picked = RTSCore.findBestCombatTarget(wFocus, aiUnit, 400, true);
  assert.equal(picked.id, damaged.id, 'Focus-fire should target already-damaged enemy over full-HP unit');

  // 4. Smart Chitin Dash: AI Juggernaut closes gap on player Sniper
  const wDash = RTSCore.createInitialWorld('tech', 'hard');
  RTSCore.applyUpgradeToTeam(wDash, 'enemy', 'bruiser');
  const aiJugg = wDash.spawnUnit('enemy', 'bio', 'bruiser', 1100, 900, wDash.upgrades.enemy);
  const pSniper = wDash.spawnUnit('player', 'tech', 'sniper', 1310, 900, wDash.upgrades.player);
  pSniper.order = 'hold';
  RTSCore.stepSimulation(wDash, 0.05);
  assert.ok(aiJugg.dashTimer > 0 && aiJugg.targetId === pSniper.id, 'Chitin AI Juggernaut should Dash specifically to close the gap on player Sniper');

  // 5. Immediate Base Defense: attacking AI nexus rallies idle/remote AI combat units back to defend
  const wDef = RTSCore.createInitialWorld('tech', 'medium');
  const eNexus = wDef.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  const aiSquadUnit = wDef.spawnUnit('enemy', 'bio', 'infantry', 1200, 1000, wDef.upgrades.enemy);
  const attacker = wDef.spawnUnit('player', 'tech', 'infantry', eNexus.x - 140, eNexus.y + 80, wDef.upgrades.player);
  RTSCore.applyDamage(wDef, eNexus, 40, attacker, {});
  wDef.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wDef, 0.05);
  assert.equal(aiSquadUnit.order, 'attackMove');
  assert.ok(Math.hypot(aiSquadUnit.targetX - attacker.x, aiSquadUnit.targetY - attacker.y) < 40, 'AI combat squad must immediately rally to defend its attacked base');
});

test('iOS Safari double-tap zoom guard blocks rapid single-finger taps within 300ms and ignores multi-touch gestures', () => {
  const guard = RTSCore.createDoubleTapZoomGuard(300);

  // First single-finger tap -> do not preventDefault
  guard.onTouchStart(1);
  assert.equal(guard.shouldPreventDefault(1000, 0, 1), false);

  // Second single-finger tap within 300ms -> preventDefault to block Safari double-tap zoom
  guard.onTouchStart(1);
  assert.equal(guard.shouldPreventDefault(1220, 0, 1), true);

  // Tap after > 300ms -> normal tap, do not preventDefault
  guard.onTouchStart(1);
  assert.equal(guard.shouldPreventDefault(1600, 0, 1), false);

  // Two-finger pinch gesture lifting within 300ms -> must NOT be treated as double-tap
  guard.onTouchStart(2);
  assert.equal(guard.shouldPreventDefault(1700, 1, 1), false);
  assert.equal(guard.shouldPreventDefault(1740, 0, 1), false);

  // Verify required CSS touch-action & button rules exist in both src/index.css and index.html
  const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(css.includes('touch-action: manipulation;'), 'src/index.css must set touch-action: manipulation');
  assert.ok(css.includes('touch-action: none;'), 'src/index.css must set touch-action: none');
  assert.ok(css.includes('[role="button"]') && css.includes('-webkit-touch-callout: none;'), 'src/index.css must style button and [role="button"]');
  assert.ok(html.includes('touch-action: manipulation;'), 'index.html must set touch-action: manipulation');
  assert.ok(html.includes('[role="button"]') && html.includes('-webkit-touch-callout: none;'), 'index.html must style button and [role="button"]');
  assert.ok(html.includes('function createHudActionButton') && html.includes("btn.addEventListener('pointerdown'"), 'HUD buttons must trigger on pointerdown');
  assert.ok(html.includes("btn.addEventListener('touchstart'") && html.includes("btn.addEventListener('touchend'"), 'HUD buttons must attach touchstart and touchend preventDefault');
  assert.ok(html.includes("addEventListener('touchend'") && html.includes('{ passive: false }'), 'index.html must attach non-passive global touchend listener');
});

test('index.html embeds a valid 180x180 opaque PNG apple-touch-icon data URI and iOS web app meta tags', async () => {
  const zlib = await import('node:zlib');
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  assert.ok(
    html.includes('<meta name="apple-mobile-web-app-title" content="Vanguard Rift" />'),
    'index.html must declare apple-mobile-web-app-title'
  );
  assert.ok(
    html.includes('<meta name="apple-mobile-web-app-capable" content="yes" />'),
    'index.html must declare apple-mobile-web-app-capable'
  );

  const match = html.match(/<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="data:image\/png;base64,([A-Za-z0-9+/=]+)"\s*\/>/);
  assert.ok(match, 'index.html must include <link rel="apple-touch-icon" sizes="180x180" href="data:image/png;base64,..." />');

  const png = Buffer.from(match[1], 'base64');
  // Verify 8-byte PNG signature
  assert.deepEqual(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], 'data URI must decode to a valid PNG signature');
  // Verify IHDR chunk type, dimensions (180x180), bit depth (8), and opaque RGB colorType (2)
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 180, 'apple-touch-icon PNG width must be 180');
  assert.equal(png.readUInt32BE(20), 180, 'apple-touch-icon PNG height must be 180');
  assert.equal(png[24], 8, 'PNG bit depth must be 8');
  assert.equal(png[25], 2, 'PNG colorType must be 2 (opaque RGB with no transparency)');

  // Decompress IDAT and confirm top-left corner pixel is exact #0B1120 (11, 17, 32)
  let offset = 8;
  const idatChunks: Buffer[] = [];
  while (offset < png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'IDAT') idatChunks.push(png.subarray(offset + 8, offset + 8 + len));
    offset += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  assert.deepEqual([raw[1], raw[2], raw[3]], [11, 17, 32], 'Full-bleed corner background must match #0B1120');
});

test('Fabs hotkey logic selects only active Fabs, queues into shortest queue in parallel, and detects 300ms double-tap global rally at viewport center', () => {
  const world = RTSCore.createInitialWorld('tech', 'easy');
  world.resources.player = 1000;

  // Spawn 2 completed War Fabs and 1 under-construction War Fab
  const fab1 = world.spawnBuilding('player', 'tech', 'military', 420, 1500, true);
  const fab2 = world.spawnBuilding('player', 'tech', 'military', 560, 1500, true);
  const fabUnbuilt = world.spawnBuilding('player', 'tech', 'military', 700, 1500, false);

  const activeFabs = RTSCore.getActiveFabricators(world, 'player');
  assert.equal(activeFabs.length, 2, 'Only completed military Fabricators should count as active Fabs');
  assert.ok(!activeFabs.some((f: any) => f.id === fabUnbuilt.id), 'Unbuilt Fabricator must be excluded');

  // Queue 3 units in parallel -> must distribute evenly to whichever Fab has the shortest queue
  const r1 = RTSCore.queueUnitTrainingParallel(world, activeFabs, 'infantry');
  const r2 = RTSCore.queueUnitTrainingParallel(world, activeFabs, 'bruiser');
  const r3 = RTSCore.queueUnitTrainingParallel(world, activeFabs, 'sniper');
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(fab1.queue.length, 2, 'Fab 1 should receive 1st and 3rd queued units');
  assert.equal(fab2.queue.length, 1, 'Fab 2 should receive 2nd queued unit when it has the shortest queue');

  // Next queued unit goes to fab2 (queue length 1 < 2)
  const r4 = RTSCore.queueUnitTrainingParallel(world, activeFabs, 'infantry');
  assert.equal(r4.ok, true);
  assert.equal(r4.buildingId, fab2.id, 'Parallel queueing must pick Fab 2 when its queue is shorter');
  assert.equal(fab2.queue.length, 2);

  // Double-tap detector within 300ms window
  const detector = RTSCore.createDoubleTapActionDetector(300);
  assert.equal(detector.registerTap(1000), 'single');
  assert.equal(detector.registerTap(1220), 'double', 'Second tap within 300ms must trigger double-tap global rally');
  assert.equal(detector.registerTap(1320), 'single', 'Third tap starts a fresh cycle after double-tap reset');
  assert.equal(detector.registerTap(1700), 'single', 'Tap after >300ms must remain a single tap');

  // Viewport center world coordinates account for camera zoom and set rally on all active Fabs
  const center1x = RTSCore.getViewportCenterWorld({ x: 600, y: 400, zoom: 1 }, 1000, 800);
  assert.equal(center1x.x, 1100);
  assert.equal(center1x.y, 800);

  const center2x = RTSCore.getViewportCenterWorld({ x: 600, y: 400, zoom: 2 }, 1000, 800);
  assert.equal(center2x.x, 850);
  assert.equal(center2x.y, 600);

  const ralliedCount = RTSCore.setBuildingRallyPoint(activeFabs, center2x.x, center2x.y);
  assert.equal(ralliedCount, 2);
  assert.equal(fab1.rallyX, 850);
  assert.equal(fab1.rallyY, 600);
  assert.equal(fab2.rallyX, 850);
  assert.equal(fab2.rallyY, 600);

  // Verify Fabs & Chitin Bruiser macro hotkey DOM markup and iOS touch-safety bindings exist in index.html
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-fabs-hotkey"'), 'index.html must include the dedicated Fabs hotkey button');
  assert.ok(html.includes('id="btn-bruiser-hotkey"'), 'index.html must include the Chitin Juggernauts Dash macro button');
  assert.ok(html.includes('function bindMacroHotkeyButton') && html.includes("btnEl.addEventListener('pointerdown'"), 'Macro hotkeys must handle gestures via pointerdown');
  assert.ok(html.includes("btnEl.addEventListener('touchstart'") && html.includes("btnEl.addEventListener('touchend'"), 'Macro hotkeys must attach non-passive touchstart/touchend preventDefault');
});

test('Military production building cap is increased to 4 and Chitin Juggernaut Dash macro aims all ready bruisers at tapped target', () => {
  // 1. Verify MAX_MILITARY_BUILDINGS is 4 (allows 4 War Fabs / Marrow Pits, blocks 5th)
  assert.equal(RTSCore.MAX_MILITARY_BUILDINGS, 4, 'Military production building cap must be 4 (+1 from previous 3)');
  const wCap = RTSCore.createInitialWorld('tech', 'easy');
  wCap.resources.player = 2000;
  const builder = wCap.spawnUnit('player', 'tech', 'builder', 420, 1500, wCap.upgrades.player);
  const coords = [[500, 1500], [640, 1500], [780, 1500], [920, 1500], [1060, 1500]];
  for (let i = 0; i < 4; i++) {
    const res = RTSCore.startBuildingConstruction(wCap, builder, 'military', coords[i][0], coords[i][1]);
    assert.equal(res.ok, true, `Should allow building military structure #${i + 1}`);
  }
  const fifth = RTSCore.startBuildingConstruction(wCap, builder, 'military', coords[4][0], coords[4][1]);
  assert.equal(fifth.ok, false, '5th military structure must be blocked at cap 4');

  // 2. Verify Chitin Juggernaut selection + targeted Dash macro
  const wBio = RTSCore.createInitialWorld('bio', 'easy');
  const b1 = wBio.spawnUnit('player', 'bio', 'bruiser', 500, 1400, wBio.upgrades.player);
  const b2 = wBio.spawnUnit('player', 'bio', 'bruiser', 560, 1460, wBio.upgrades.player);
  wBio.spawnUnit('player', 'bio', 'infantry', 520, 1420, wBio.upgrades.player);

  const activeBruisers = RTSCore.getActiveBruisers(wBio, 'player');
  assert.equal(activeBruisers.length, 2, 'getActiveBruisers must select all alive Chitin Juggernauts');

  // Before Predator Dash upgrade -> cannot dash
  assert.equal(RTSCore.triggerBioBruiserDash(wBio, activeBruisers, 900, 1200), 0);

  // Research Predator Dash upgrade -> targeted dash aims straight at (900, 1200) and follows through with attackMove
  RTSCore.applyUpgradeToTeam(wBio, 'player', 'bruiser');
  const dashed = RTSCore.triggerBioBruiserDash(wBio, activeBruisers, 900, 1200);
  assert.equal(dashed, 2, 'All ready Chitin Juggernauts should dash toward the tapped coordinates');
  assert.ok(b1.dashTimer > 0 && b2.dashTimer > 0);
  assert.ok(b1.dashDirX > 0.7 && b1.dashDirY < -0.3, 'Juggernaut 1 must lunge toward (900, 1200)');
  assert.equal(b1.order, 'attackMove');
  assert.equal(b1.targetX, 900);
  assert.equal(b1.targetY, 1200);
  assert.equal(b2.targetX, 900);
  assert.equal(b2.targetY, 1200);
});

test('1v1 P2P room code helpers, invite URL generation, and team/outcome perspective helpers work cleanly', () => {
  const code = RTSCore.generateRoomCode();
  assert.equal(code.length, 4);
  assert.match(code, /^[A-Z0-9]{4}$/);

  assert.equal(RTSCore.normalizeRoomCode(' a9!b2z '), 'A9B2');
  assert.equal(RTSCore.parseRoomParamFromSearch('?room=ab3x&foo=1'), 'AB3X');
  assert.equal(RTSCore.parseRoomParamFromSearch('?room=12'), '');
  assert.equal(RTSCore.buildInviteUrl('https://vanguardrift.app', '/', 'ab3x'), 'https://vanguardrift.app/?room=AB3X');

  assert.equal(RTSCore.getLocalTeam('single'), 'player');
  assert.equal(RTSCore.getLocalTeam('pvp_host'), 'player');
  assert.equal(RTSCore.getLocalTeam('pvp_guest'), 'enemy');
  assert.equal(RTSCore.getOpponentTeam('player'), 'enemy');
  assert.equal(RTSCore.getOpponentTeam('enemy'), 'player');

  assert.equal(RTSCore.getOutcomeForTeam('victory', 'player'), 'victory');
  assert.equal(RTSCore.getOutcomeForTeam('victory', 'enemy'), 'defeat');
  assert.equal(RTSCore.getOutcomeForTeam('defeat', 'enemy'), 'victory');
  assert.equal(RTSCore.getOutcomeForTeam(null, 'enemy'), null);
});

test('1v1 PvP mirror matchups spawn chosen identical factions, enforce 1.0x miner yield, and disable AI simulation', () => {
  const wMirrorTech = RTSCore.createInitialWorld('tech', 'hard', { isPvp: true, enemyFaction: 'tech' });
  assert.equal(wMirrorTech.isPvp, true);
  assert.equal(wMirrorTech.playerFaction, 'tech');
  assert.equal(wMirrorTech.enemyFaction, 'tech');
  const pNexus = wMirrorTech.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const eNexus = wMirrorTech.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  assert.equal(pNexus.faction, 'tech');
  assert.equal(eNexus.faction, 'tech');

  const wMirrorBio = RTSCore.createInitialWorld('bio', 'hard', { isPvp: true, enemyFaction: 'bio' });
  assert.equal(wMirrorBio.playerFaction, 'bio');
  assert.equal(wMirrorBio.enemyFaction, 'bio');

  // Give enemy high resources and step sim: in PvP mode AI must NOT auto-train builders/units
  wMirrorTech.resources.enemy = 2000;
  for (let i = 0; i < 400; i++) RTSCore.stepSimulation(wMirrorTech, 0.05);
  assert.equal(RTSCore.countTeamTotalUnits(wMirrorTech, 'enemy', true), 2, 'PvP mode must disable Enemy AI production');
  assert.equal(wMirrorTech.totalMined.player, wMirrorTech.totalMined.enemy, 'PvP miner income must be strictly symmetric (1.0x)');
});

test('Host snapshot sync and Guest applyRemoteCommand synchronize world state and enforce team ownership boundaries', () => {
  const hostWorld = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });
  const guestWorld = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });

  hostWorld.resources.enemy = 1200;
  const guestNexus = hostWorld.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  const hostNexus = hostWorld.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const guestBuilder = hostWorld.spawnUnit('enemy', 'bio', 'builder', guestNexus.x - 90, guestNexus.y + 40, hostWorld.upgrades.enemy);
  const guestPit = hostWorld.spawnBuilding('enemy', 'bio', 'military', guestNexus.x - 140, guestNexus.y + 90, true);
  const guestJugg = hostWorld.spawnUnit('enemy', 'bio', 'bruiser', guestNexus.x - 180, guestNexus.y + 120, hostWorld.upgrades.enemy);
  RTSCore.applyUpgradeToTeam(hostWorld, 'enemy', 'bruiser');

  // Guest cannot command Host ('player') buildings or units
  const crossTeam = RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'queueUnit',
    buildingId: hostNexus.id,
    role: 'miner'
  });
  assert.equal(crossTeam.ok, false, 'Guest command must reject Host-owned entities');

  // Guest commands: queue unit, set rally, build structure, targeted bruiser dash, unit move order
  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'queueParallel',
    buildingIds: [guestPit.id],
    role: 'infantry'
  }).ok, true);
  assert.equal(guestPit.queue.length, 1);

  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'setRally',
    buildingIds: [guestPit.id],
    x: 1120,
    y: 940
  }).ok, true);
  assert.equal(guestPit.rallyX, 1120);
  assert.equal(guestPit.rallyY, 940);

  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'buildStructure',
    builderId: guestBuilder.id,
    role: 'bioTurret',
    x: guestNexus.x - 210,
    y: guestNexus.y + 140
  }).ok, true);

  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'bruiserDash',
    unitIds: [guestJugg.id],
    x: 1100,
    y: 900
  }).ok, true);
  assert.ok(guestJugg.dashTimer > 0);

  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', {
    type: 'unitOrder',
    unitIds: [guestJugg.id],
    order: 'attackMove',
    x: 1050,
    y: 880
  }).ok, true);

  for (let i = 0; i < 40; i++) RTSCore.stepSimulation(hostWorld, 0.05);

  const snap = RTSCore.serializeWorldSnapshot(hostWorld);
  RTSCore.applyWorldSnapshot(guestWorld, snap);

  assert.equal(guestWorld.resources.enemy, Math.round(hostWorld.resources.enemy));
  const syncedPit = guestWorld.entities.find((e: any) => e.id === guestPit.id);
  const syncedJugg = guestWorld.entities.find((e: any) => e.id === guestJugg.id);
  assert.ok(syncedPit && syncedPit.rallyX === 1120 && syncedPit.rallyY === 940);
  assert.ok(syncedJugg && syncedJugg.walkPhase > 0);
});

test('Axiom Aegis Pylon Shield Overcharge bursts +85 shield to nearby friendly Tech entities and enforces 14s cooldown', () => {
  const w = RTSCore.createInitialWorld('tech', 'easy');
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const pylon = w.spawnBuilding('player', 'tech', 'shieldBooster', nexus.x + 120, nexus.y - 60, true);
  const trooper = w.spawnUnit('player', 'tech', 'bruiser', pylon.x + 40, pylon.y, w.upgrades.player);
  RTSCore.applyDamage(w, trooper, 95, null, {});
  const damagedShield = trooper.shield;

  const res1 = RTSCore.triggerShieldOvercharge(w, [pylon]);
  assert.equal(res1.ok, true);
  assert.equal(res1.activated, 1);
  assert.ok(trooper.shield >= Math.min(trooper.maxShield, damagedShield + 85));
  assert.ok(pylon.overchargeCooldown >= 13.9);

  // Immediate second trigger blocked by cooldown
  const res2 = RTSCore.triggerShieldOvercharge(w, [pylon]);
  assert.equal(res2.ok, false);

  // Remote command also supports shieldOvercharge
  pylon.overchargeCooldown = 0;
  RTSCore.applyDamage(w, trooper, 60, null, {});
  const remoteRes = RTSCore.applyRemoteCommand(w, 'player', { type: 'shieldOvercharge', buildingIds: [pylon.id] });
  assert.equal(remoteRes.ok, true);
});

test('15-second disconnect grace tracker counts down, expires at 15s, and cancels cleanly on reconnect', () => {
  const tracker = RTSCore.createDisconnectGraceTracker(15);
  assert.equal(tracker.isActive(), false);

  tracker.start(10000, 'Opponent disconnected');
  assert.equal(tracker.isActive(), true);
  const mid = tracker.step(16200);
  assert.equal(mid.active, true);
  assert.equal(mid.expired, false);
  assert.equal(mid.remainingSeconds, 9);

  // Reconnect before 15s cancels forfeit countdown
  tracker.cancel();
  assert.equal(tracker.isActive(), false);
  assert.equal(tracker.step(30000).expired, false);

  // Start again and let full 15s elapse
  tracker.start(50000, 'Host disconnected');
  const end = tracker.step(65000);
  assert.equal(end.expired, true);
  assert.equal(end.remainingSeconds, 0);
});

test('Leaderboard manager stores PvP wins/losses and Hard AI fastest times cleanly in localStorage until FIREBASE_CONFIG is filled', async () => {
  assert.equal(RTSCore.isFirebaseConfigured({ apiKey: 'YOUR_FIREBASE_API_KEY', projectId: 'YOUR_PROJECT_ID' }), false);
  assert.equal(RTSCore.isFirebaseConfigured({ apiKey: 'AIzaSyRealKey123', projectId: 'vanguard-rift-prod' }), true);

  const mem = new Map<string, string>();
  const mockStore = {
    getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
    setItem: (k: string, v: string) => { mem.set(k, v); }
  };
  const mgr = RTSCore.createLeaderboardManager(mockStore, null);

  mgr.saveCallsign('NovaPrime');
  assert.equal(mgr.getCallsign(), 'NovaPrime');

  await mgr.submitResult({ playerName: 'NovaPrime', faction: 'tech', type: 'pvpWin', updatedAt: 100 });
  await mgr.submitResult({ playerName: 'NovaPrime', faction: 'tech', type: 'pvpWin', updatedAt: 200 });
  await mgr.submitResult({ playerName: 'NovaPrime', faction: 'tech', type: 'hardAiWin', seconds: 310, updatedAt: 210 });
  await mgr.submitResult({ playerName: 'NovaPrime', faction: 'tech', type: 'hardAiWin', seconds: 245, updatedAt: 220 });
  await mgr.submitResult({ playerName: 'Kerrigan99', faction: 'bio', type: 'pvpWin', updatedAt: 300 });
  await mgr.submitResult({ playerName: 'Kerrigan99', faction: 'bio', type: 'pvpLoss', updatedAt: 305 });
  await mgr.submitResult({ playerName: 'Kerrigan99', faction: 'bio', type: 'hardAiWin', seconds: 198, updatedAt: 310 });

  const loaded = await mgr.loadEntries();
  assert.equal(loaded.mode, 'local');
  const pvpSorted = RTSCore.sortPvpLeaderboard(loaded.entries);
  assert.equal(pvpSorted[0].playerName, 'NovaPrime');
  assert.equal(pvpSorted[0].pvpWins, 2);

  const aiSorted = RTSCore.sortHardAiLeaderboard(loaded.entries);
  assert.equal(aiSorted[0].playerName, 'Kerrigan99');
  assert.equal(aiSorted[0].bestHardAiSeconds, 198);
  assert.equal(aiSorted[1].bestHardAiSeconds, 245, 'Personal Hard AI time must keep best fastest record');
});

test('index.html includes pinned Trystero 0.27.0 import, FIREBASE_CONFIG placeholder, and Multiplayer/Leaderboard/Callsign/Disconnect modals', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.trystero, '0.27.0', 'Must pin trystero explicitly to 0.27.0 in package.json');
  assert.ok(html.includes("from 'trystero'"), 'Must import joinRoom/relay helpers from pinned trystero package');
  assert.ok(html.includes('const FIREBASE_CONFIG = {'), 'Must declare FIREBASE_CONFIG placeholder near top of script');
  assert.ok(html.includes('id="screen-multiplayer"'), 'Must include Multiplayer Lobby modal');
  assert.ok(html.includes('id="screen-leaderboard"'), 'Must include Leaderboard modal');
  assert.ok(html.includes('id="screen-callsign"'), 'Must include Callsign prompt modal');
  assert.ok(html.includes('id="screen-disconnect"'), 'Must include 15s Disconnect Countdown modal');
});

test('Axiom Vanguard Shield Boost grants simultaneous overshield, absorbs damage before shield/HP, and expires on timer', () => {
  const cfg = RTSCore.ABILITY_AND_SINK_CONFIG.shieldBoost;
  assert.ok(cfg && cfg.shieldHp > 0 && cfg.shieldDuration > 0 && cfg.shieldCooldown > 0);

  const w = RTSCore.createInitialWorld('tech', 'easy');
  const v1 = w.spawnUnit('player', 'tech', 'bruiser', 500, 1400, w.upgrades.player);
  const v2 = w.spawnUnit('player', 'tech', 'bruiser', 560, 1400, w.upgrades.player);
  const trooper = w.spawnUnit('player', 'tech', 'infantry', 530, 1430, w.upgrades.player);
  v2.shieldBoostCooldown = 5.0; // On cooldown -> skipped

  const res = RTSCore.triggerTechBruiserShieldBoost(w, [v1, v2, trooper]);
  assert.equal(res.ok, true);
  assert.equal(res.activated, 1, 'Only off-cooldown Vanguards receive overshield');
  assert.equal(v1.overshield, cfg.shieldHp);
  assert.equal(v1.overshieldTimer, cfg.shieldDuration);
  assert.equal(v1.shieldBoostCooldown, cfg.shieldCooldown);
  assert.equal(v2.overshield, 0);
  assert.equal(trooper.overshield, 0);

  // Overshield absorbs incoming damage BEFORE regular shield and HP
  const origShield = v1.shield;
  const origHp = v1.hp;
  RTSCore.applyDamage(w, v1, 40, null, {});
  assert.equal(v1.overshield, cfg.shieldHp - 40);
  assert.equal(v1.shield, origShield, 'Regular shield untouched while overshield absorbs hit');
  assert.equal(v1.hp, origHp, 'HP untouched while overshield absorbs hit');

  // Overflow beyond remaining overshield spills into regular shield first
  const remOv = v1.overshield;
  RTSCore.applyDamage(w, v1, remOv + 25, null, {});
  assert.equal(v1.overshield, 0);
  assert.equal(v1.shield, origShield - 25);
  assert.equal(v1.hp, origHp);

  // Re-activate after cooldown clears and verify expiration after shieldDuration
  v1.shieldBoostCooldown = 0;
  v2.shieldBoostCooldown = 0;
  const both = RTSCore.triggerTechBruiserShieldBoost(w, [v1, v2]);
  assert.equal(both.activated, 2, 'All living off-cooldown Vanguards activate simultaneously');
  const totalTicks = Math.ceil(cfg.shieldDuration / 0.05) + 2;
  for (let i = 0; i < totalTicks; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(v1.overshield, 0, 'Temporary overshield expires cleanly after shieldDuration');
  assert.equal(v2.overshield, 0);
});

test('Axiom Time Boost is research-gated, stacks cleanly, accelerates production and cooldown recovery, and respects maxStacks', () => {
  const cfg = RTSCore.ABILITY_AND_SINK_CONFIG.timeBoost;
  const w = RTSCore.createInitialWorld('tech', 'easy');
  w.resources.player = 1500;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const fab = w.spawnBuilding('player', 'tech', 'military', nexus.x + 120, nexus.y - 60, true);
  const bay = w.spawnBuilding('player', 'tech', 'upgrade', nexus.x - 100, nexus.y - 80, true);
  const vanguard = w.spawnUnit('player', 'tech', 'bruiser', nexus.x + 80, nexus.y - 120, w.upgrades.player);

  // Locked before Time Boost research completes
  assert.equal(RTSCore.triggerTechTimeBoost(w, 'player').ok, false);

  // Research Time Boost at Research Bay
  const rStart = RTSCore.startUpgradeResearch(w, bay, 'timeBoost');
  assert.equal(rStart.ok, true);
  const resSteps = Math.ceil(cfg.researchTime / 0.05) + 2;
  for (let i = 0; i < resSteps; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(w.upgrades.player.timeBoost, true, 'Time Boost unlock persists after Research Bay completes it');

  // Trigger stack 1 and stack 2
  const tb1 = RTSCore.triggerTechTimeBoost(w, 'player');
  assert.equal(tb1.ok, true);
  assert.equal(tb1.stacks, 1);
  assert.equal(tb1.multiplier, 1 + cfg.speedMultiplierPerStack);

  const tb2 = RTSCore.triggerTechTimeBoost(w, 'player');
  assert.equal(tb2.ok, true);
  assert.equal(tb2.stacks, 2);
  assert.ok(Math.abs(tb2.multiplier - (1 + 2 * cfg.speedMultiplierPerStack)) < 1e-6);

  // Verify Fab training & Vanguard Shield Boost cooldown tick faster by multiplier
  RTSCore.queueUnitTraining(w, fab, 'infantry');
  const initialTrain = fab.trainTimer;
  vanguard.shieldBoostCooldown = 10.0;
  RTSCore.stepSimulation(w, 0.05);
  const expectedDelta = 0.05 * tb2.multiplier;
  assert.ok(Math.abs((initialTrain - fab.trainTimer) - expectedDelta) < 0.01, 'Time Boost accelerates War Fab production');
  assert.ok(Math.abs((10.0 - vanguard.shieldBoostCooldown) - expectedDelta) < 0.01, 'Time Boost accelerates Vanguard Shield Boost cooldown');

  // Reach maxStacks and ensure further stacks are blocked
  for (let s = 3; s <= cfg.maxStacks; s++) {
    assert.equal(RTSCore.triggerTechTimeBoost(w, 'player').ok, true);
  }
  assert.equal(w.timeBoost.player.stacks, cfg.maxStacks);
  assert.equal(RTSCore.triggerTechTimeBoost(w, 'player').ok, false, 'Must block stacks beyond maxStacks');
});

test('Chitin Evolution Spire unlocks evolution sink, scales costs across 5/10/20 tiers, persists if Spire is destroyed, and buffs Chitin army', () => {
  const cfg = RTSCore.ABILITY_AND_SINK_CONFIG.chitinEvolution;
  const w = RTSCore.createInitialWorld('bio', 'easy');
  w.resources.player = 5000;
  const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const builder = w.spawnUnit('player', 'bio', 'builder', nexus.x + 80, nexus.y - 60, w.upgrades.player);
  const skitter = w.spawnUnit('player', 'bio', 'infantry', nexus.x + 120, nexus.y - 90, w.upgrades.player);
  const pit = w.spawnBuilding('player', 'bio', 'military', nexus.x + 150, nexus.y - 20, true);
  const baseHp = skitter.maxHp;
  const baseDmg = skitter.damage;
  const baseCd = skitter.cooldown;
  const baseSpd = skitter.speed;

  // Cannot click evolve without a built Evolution Spire
  assert.equal(RTSCore.triggerChitinEvolutionClick(w, 'player').ok, false);

  // Build Evolution Spire via Weaver
  const buildRes = RTSCore.startBuildingConstruction(w, builder, 'evoChamber', nexus.x + 180, nexus.y - 140);
  assert.equal(buildRes.ok, true);
  for (let i = 0; i < 200; i++) RTSCore.stepSimulation(w, 0.05);
  assert.equal(buildRes.site.built, true);
  assert.equal(w.chitinEvo.player.everBuilt, true);

  // Clicks 1-5 at tier1ClickCost -> unlocks Tier 1 on 5th click
  for (let c = 1; c <= 5; c++) {
    const beforeRes = w.resources.player;
    const r = RTSCore.triggerChitinEvolutionClick(w, 'player');
    assert.equal(r.ok, true);
    assert.equal(beforeRes - w.resources.player, cfg.tier1ClickCost);
    if (c < 5) assert.equal(r.tier, 0);
    else assert.equal(r.unlockedTier, 1);
  }
  assert.ok(skitter.maxHp > baseHp && skitter.damage > baseDmg && skitter.cooldown < baseCd && skitter.speed > baseSpd, 'Tier 1 buffs Chitin units');

  // Destroy the Evolution Spire -> locks clicking while preserving progress (5 clicks, Tier 1, everBuilt)
  buildRes.site.dead = true;
  RTSCore.stepSimulation(w, 0.05);
  assert.equal(RTSCore.triggerChitinEvolutionClick(w, 'player').ok, false, 'Must lock sink clicking when no Evolution Spire stands');
  assert.equal(w.chitinEvo.player.clicks, 5, 'Clicks persist after Spire destruction');
  assert.equal(w.chitinEvo.player.tier, 1, 'Unlocked tier persists after Spire destruction');
  assert.equal(w.chitinEvo.player.everBuilt, true);

  // Rebuild an Evolution Spire and advance clicks 6-10 (tier2ClickCost) & 11-20 (tier3ClickCost)
  w.spawnBuilding('player', 'bio', 'evoChamber', nexus.x + 180, nexus.y - 140, true);
  for (let c = 6; c <= 10; c++) {
    const beforeRes = w.resources.player;
    const r = RTSCore.triggerChitinEvolutionClick(w, 'player');
    assert.equal(r.ok, true);
    assert.equal(beforeRes - w.resources.player, cfg.tier2ClickCost);
  }
  assert.equal(w.chitinEvo.player.tier, 2);

  for (let c = 11; c <= 20; c++) {
    const beforeRes = w.resources.player;
    const r = RTSCore.triggerChitinEvolutionClick(w, 'player');
    assert.equal(r.ok, true);
    assert.equal(beforeRes - w.resources.player, cfg.tier3ClickCost);
  }
  assert.equal(w.chitinEvo.player.tier, 3);
  assert.equal(RTSCore.triggerChitinEvolutionClick(w, 'player').ok, false, 'Caps at 20 clicks');

  // Newly trained Chitin units also inherit Tier 3 bonuses
  RTSCore.queueUnitTraining(w, pit, 'infantry');
  for (let i = 0; i < 100; i++) RTSCore.stepSimulation(w, 0.05);
  const newSkitter = w.entities.find((e: any) => !e.dead && e.team === 'player' && e.role === 'infantry' && e.id !== skitter.id);
  assert.ok(newSkitter && newSkitter.maxHp === skitter.maxHp && newSkitter.damage === skitter.damage, 'Newly trained units inherit Tier 3 evolution stats');
});

test('1v1 P2P sync, AI usage, and HUD hotbar/sink markup integrate Shield Boost, Time Boost, and Evolution Spire', () => {
  const hostWorld = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });
  const guestWorld = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });
  hostWorld.resources.player = 2000;
  hostWorld.resources.enemy = 2000;

  // Host Axiom Vanguard Shield Boost + Time Boost snapshot sync
  const hostVanguard = hostWorld.spawnUnit('player', 'tech', 'bruiser', 500, 1400, hostWorld.upgrades.player);
  hostWorld.upgrades.player.timeBoost = true;
  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'player', { type: 'bruiserShieldBoost', unitIds: [hostVanguard.id] }).ok, true);
  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'player', { type: 'timeBoost' }).ok, true);

  // Guest Chitin Evolution Spire + remote chitinEvolve command
  const gNexus = hostWorld.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  const gSpire = hostWorld.spawnBuilding('enemy', 'bio', 'evoChamber', gNexus.x - 160, gNexus.y + 80, true);
  hostWorld.chitinEvo.enemy.everBuilt = true;
  assert.equal(RTSCore.applyRemoteCommand(hostWorld, 'enemy', { type: 'chitinEvolve' }).ok, true);

  const snap = RTSCore.serializeWorldSnapshot(hostWorld);
  RTSCore.applyWorldSnapshot(guestWorld, snap);
  const syncedVanguard = guestWorld.entities.find((e: any) => e.id === hostVanguard.id);
  const syncedSpire = guestWorld.entities.find((e: any) => e.id === gSpire.id);
  assert.ok(syncedVanguard && syncedVanguard.overshield > 0 && syncedVanguard.shieldBoostCooldown > 0);
  assert.equal(guestWorld.timeBoost.player.stacks, 1);
  assert.ok(syncedSpire && syncedSpire.role === 'evoChamber');
  assert.equal(guestWorld.chitinEvo.enemy.clicks, 1);
  assert.equal(guestWorld.chitinEvo.enemy.everBuilt, true);

  // AI lightly adopts Shield Boost & Chitin Evolution Spire
  const wAiTech = RTSCore.createInitialWorld('bio', 'hard'); // Player=bio, AI=tech
  const aiVanguard = wAiTech.spawnUnit('enemy', 'tech', 'bruiser', 1900, 500, wAiTech.upgrades.enemy);
  aiVanguard.shield = 20;
  wAiTech.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wAiTech, 0.05);
  assert.ok(aiVanguard.overshield > 0, 'Axiom AI should pop Vanguard Shield Boost when damaged in combat');

  // Verify index.html wires Slot 3 sink hotkey, both-faction Slot 2, and centralized config
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(html.includes('const ABILITY_AND_SINK_CONFIG = {'), 'index.html must expose centralized ABILITY_AND_SINK_CONFIG');
  assert.ok(html.includes('id="btn-sink-hotkey"'), 'index.html must render dedicated Slot 3 sink hotkey button');
  assert.ok(html.includes('bindMacroHotkeyButton(elSinkHotkeyBtn, triggerSinkHotkey)'), 'Slot 3 sink button must use iOS touch-safe pointerdown handler');
  assert.ok(html.includes('function drawBioEvoSpire'), 'Renderer must draw Chitin Evolution Spire');
});

test('Chitin Scout trains from Brood Heart, has balanced recon stats, scales with Evolution, and syncs in AI & P2P', () => {
  const sCfg = RTSCore.ABILITY_AND_SINK_CONFIG.chitinScout;
  const scoutSpec = RTSCore.UNIT_BASE_SPECS.bio.scout;
  const infSpec = RTSCore.UNIT_BASE_SPECS.bio.infantry;

  assert.ok(sCfg && scoutSpec, 'Chitin Scout config and unit spec must exist');
  assert.ok(scoutSpec.hp < infSpec.hp, 'Scout must have lower HP than Skitterer');
  assert.ok(scoutSpec.damage < infSpec.damage, 'Scout must deal less damage than Skitterer');
  assert.ok(scoutSpec.speed > infSpec.speed, 'Scout must move faster than Skitterer');
  assert.ok(scoutSpec.vision > infSpec.vision, 'Scout must have wider vision than Skitterer');
  assert.ok(scoutSpec.cost < infSpec.cost, 'Scout must be cheaper than Skitterer');
  assert.ok(scoutSpec.trainTime < infSpec.trainTime, 'Scout must train faster than Skitterer');

  // Chitin Nexus training + shared queue + supply cap + rejections
  const wBio = RTSCore.createInitialWorld('bio', 'medium');
  wBio.resources.player = 500;
  const bioNexus = wBio.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const marrowPit = wBio.spawnBuilding('player', 'bio', 'military', bioNexus.x + 140, bioNexus.y - 40, true);

  const okTrain = RTSCore.queueUnitTraining(wBio, bioNexus, 'scout');
  assert.equal(okTrain.ok, true, 'Chitin Brood Heart must train Scout');
  assert.equal(RTSCore.queueUnitTraining(wBio, bioNexus, 'miner').ok, true, 'Scavenger shares Brood Heart queue');
  assert.equal(bioNexus.queue.length, 2);
  assert.equal(RTSCore.queueUnitTraining(wBio, marrowPit, 'scout').ok, false, 'Marrow Pit cannot train Scout');

  // Finish Scout training and check Evolution tier scaling
  for (let i = 0; i < Math.ceil(scoutSpec.trainTime / 0.05) + 2; i++) {
    RTSCore.stepSimulation(wBio, 0.05);
  }
  const scoutUnit = wBio.entities.find((e: any) => !e.dead && e.team === 'player' && e.role === 'scout');
  assert.ok(scoutUnit, 'Completed Brood Heart queue spawns Chitin Scout');
  const baseHp = scoutUnit.maxHp;
  wBio.chitinEvo.player.tier = 2;
  RTSCore.applyChitinEvoTierToTeam(wBio, 'player');
  assert.ok(scoutUnit.maxHp > baseHp, 'Chitin Evolution tier buffs Scouts alongside regular Chitin units');

  // Axiom Command Core must reject 'scout'
  const wTech = RTSCore.createInitialWorld('tech', 'easy');
  const techNexus = wTech.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  assert.equal(RTSCore.queueUnitTraining(wTech, techNexus, 'scout').ok, false, 'Axiom cannot train Chitin Scout');

  // Chitin AI trains and dispatches early Scout recon
  const wVsBioAi = RTSCore.createInitialWorld('tech', 'hard'); // Player=tech, AI=bio
  wVsBioAi.resources.enemy = 400;
  wVsBioAi.time = 25;
  const eNexus = wVsBioAi.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  wVsBioAi.spawnUnit('enemy', 'bio', 'builder', eNexus.x - 40, eNexus.y + 40, wVsBioAi.upgrades.enemy);
  wVsBioAi.spawnBuilding('enemy', 'bio', 'military', eNexus.x - 120, eNexus.y + 60, true);
  for (let i = 0; i < 4; i++) wVsBioAi.spawnUnit('enemy', 'bio', 'miner', eNexus.x, eNexus.y, wVsBioAi.upgrades.enemy);
  wVsBioAi.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wVsBioAi, 0.05);
  assert.ok(RTSCore.countTeamRole(wVsBioAi, 'enemy', 'unit', 'scout', true) >= 1, 'Chitin AI trains early Scout recon');
  for (let i = 0; i < Math.ceil(scoutSpec.trainTime / 0.05) + 4; i++) {
    RTSCore.stepSimulation(wVsBioAi, 0.05);
  }
  wVsBioAi.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wVsBioAi, 0.05);
  const aiScout = wVsBioAi.entities.find((e: any) => !e.dead && e.team === 'enemy' && e.role === 'scout');
  assert.ok(aiScout && aiScout.order === 'attackMove', 'Chitin AI dispatches trained Scout to recon');

  // P2P snapshot & command sync for Chitin Scout
  const hostPvp = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });
  const guestPvp = RTSCore.createInitialWorld('tech', 'medium', { isPvp: true, enemyFaction: 'bio' });
  const guestNexus = hostPvp.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  assert.equal(RTSCore.applyRemoteCommand(hostPvp, 'enemy', { type: 'queueUnit', buildingId: guestNexus.id, role: 'scout' }).ok, true);
  for (let i = 0; i < 70; i++) RTSCore.stepSimulation(hostPvp, 0.05);
  RTSCore.applyWorldSnapshot(guestPvp, RTSCore.serializeWorldSnapshot(hostPvp));
  const syncedScout = guestPvp.entities.find((e: any) => !e.dead && e.team === 'enemy' && e.role === 'scout');
  assert.ok(syncedScout && syncedScout.speed === scoutSpec.speed, 'Chitin Scout syncs across P2P host/guest snapshots');

  // Verify single-row hotbar CSS, touch-action, Scout HUD button & sprite sheet
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(html.includes('flex-wrap: nowrap;') && html.includes('touch-action: manipulation;'), 'Hotkey dock must stay single-row nowrap with touch-action: manipulation');
  assert.ok(html.includes("id: 'train-scout'"), 'Chitin Brood Heart HUD must include Train Scout action');
  assert.ok(html.includes('UNIT_SPRITE_SHEETS.bio_scout ='), 'Renderer must generate sleek Chitin Scout sprite sheet');
});

test('AI difficulty rules: Easy/Medium remain forgiving without reactive rush defense, Hard Chitin cross-map scouts and pumps 2-4 rush-defense Scouts while pausing workers, and both AIs use sinks', () => {
  const pNexusCoords = (w: any) => w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const eNexusCoords = (w: any) => w.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');

  // 1. Medium AI stays forgiving (no reactive worker-pausing Scout pump when player crosses mid-map early)
  const wMed = RTSCore.createInitialWorld('tech', 'medium'); // Player=tech, AI=bio
  wMed.resources.enemy = 400;
  wMed.time = 35;
  const medENexus = eNexusCoords(wMed);
  wMed.spawnUnit('enemy', 'bio', 'builder', medENexus.x - 40, medENexus.y + 40, wMed.upgrades.enemy);
  // 2 starting Scavengers < 6 minerTarget; invade past mid-map with 3 player Troopers
  for (let i = 0; i < 3; i++) {
    wMed.spawnUnit('player', 'tech', 'infantry', 1750 + i * 25, 650, wMed.upgrades.player);
  }
  wMed.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wMed, 0.05);
  assert.equal(medENexus.queue[0], 'miner', 'Medium AI keeps normal worker production instead of emergency Scout pumping');

  // 2. Easy AI also stays forgiving (no emergency Scout pump when rushed early)
  const wEasy = RTSCore.createInitialWorld('tech', 'easy');
  wEasy.resources.enemy = 400;
  wEasy.time = 35;
  const easyENexus = eNexusCoords(wEasy);
  wEasy.spawnUnit('enemy', 'bio', 'builder', easyENexus.x - 40, easyENexus.y + 40, wEasy.upgrades.enemy);
  for (let i = 0; i < 3; i++) {
    wEasy.spawnUnit('player', 'tech', 'infantry', 1800 + i * 25, 620, wEasy.upgrades.player);
  }
  wEasy.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wEasy, 0.05);
  assert.equal(easyENexus.queue[0], 'miner', 'Easy AI keeps normal worker production instead of emergency Scout pumping');

  // 3. Hard Chitin AI actively sends its 1 early Scout across the map toward player base
  const wHardScout = RTSCore.createInitialWorld('tech', 'hard');
  wHardScout.resources.enemy = 400;
  wHardScout.time = 25;
  const hardPN = pNexusCoords(wHardScout);
  const hardEN = eNexusCoords(wHardScout);
  wHardScout.spawnUnit('enemy', 'bio', 'builder', hardEN.x - 40, hardEN.y + 40, wHardScout.upgrades.enemy);
  wHardScout.spawnBuilding('enemy', 'bio', 'military', hardEN.x - 120, hardEN.y + 60, true);
  for (let i = 0; i < 4; i++) wHardScout.spawnUnit('enemy', 'bio', 'miner', hardEN.x, hardEN.y, wHardScout.upgrades.enemy);
  wHardScout.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wHardScout, 0.05);
  assert.equal(RTSCore.countTeamRole(wHardScout, 'enemy', 'unit', 'scout', true), 1, 'Hard Chitin AI trains 1 early cross-map Scout');
  for (let i = 0; i < Math.ceil(RTSCore.UNIT_BASE_SPECS.bio.scout.trainTime / 0.05) + 4; i++) {
    RTSCore.stepSimulation(wHardScout, 0.05);
  }
  wHardScout.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wHardScout, 0.05);
  const crossScout = wHardScout.entities.find((e: any) => !e.dead && e.team === 'enemy' && e.role === 'scout');
  assert.ok(crossScout && crossScout.order === 'attackMove', 'Hard Chitin AI dispatches early Scout');
  assert.ok(Math.hypot(crossScout.targetX - hardPN.x, crossScout.targetY - hardPN.y) < 120, 'Hard Chitin AI sends early Scout straight across map to player base');

  // 4. Hard Chitin AI emergency rush-defense: pauses Nexus workers and pumps 2-4 Scouts when player crosses mid-map early
  const wRush = RTSCore.createInitialWorld('tech', 'hard');
  wRush.resources.enemy = 400;
  wRush.time = 45;
  const rushEN = eNexusCoords(wRush);
  const rushPit = wRush.spawnBuilding('enemy', 'bio', 'military', rushEN.x - 120, rushEN.y + 60, true);
  wRush.spawnUnit('enemy', 'bio', 'builder', rushEN.x - 40, rushEN.y + 40, wRush.upgrades.enemy);
  // Only 2 starting miners (< 6 target), so normally Nexus would queue 'miner' — instead rush triggers Scout pump!
  const invader1 = wRush.spawnUnit('player', 'tech', 'infantry', 1760, 620, wRush.upgrades.player);
  const invader2 = wRush.spawnUnit('player', 'tech', 'infantry', 1800, 650, wRush.upgrades.player);
  const invader3 = wRush.spawnUnit('player', 'tech', 'infantry', 1840, 680, wRush.upgrades.player);
  for (let t = 0; t < 4; t++) {
    wRush.ai.decisionTimer = 0;
    RTSCore.stepSimulation(wRush, 0.05);
  }
  const queuedScouts = rushEN.queue.filter((r: string) => r === 'scout').length;
  const queuedMiners = rushEN.queue.filter((r: string) => r === 'miner').length;
  assert.ok(queuedScouts >= 2 && queuedScouts <= 4, `Hard Chitin AI must pump 2-4 rush-defense Scouts (got ${queuedScouts})`);
  assert.equal(queuedMiners, 0, 'Hard Chitin AI pauses worker production at Brood Heart while pumping rush-defense Scouts');
  assert.ok(rushPit.queue.length > 0, 'Marrow Pit continues training regular infantry alongside defense Scouts');

  // Once rush threats are cleared, worker production at the Nexus resumes normally
  invader1.dead = true;
  invader2.dead = true;
  invader3.dead = true;
  rushEN.queue = [];
  wRush.resources.enemy = 300;
  wRush.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wRush, 0.05);
  assert.equal(rushEN.queue[0], 'miner', 'Worker production resumes at Nexus after early rush threat clears');

  // 5. Longer-game AI sinks & Axiom Time Boost research / Shield Boost
  const wAxiomLate = RTSCore.createInitialWorld('bio', 'hard'); // Player=bio, AI=tech
  const axEN = eNexusCoords(wAxiomLate);
  wAxiomLate.resources.enemy = 600;
  wAxiomLate.upgrades.enemy.infantry = true;
  wAxiomLate.upgrades.enemy.sniper = true;
  wAxiomLate.upgrades.enemy.bruiser = true;
  wAxiomLate.upgrades.enemy.timeBoost = false;
  const bay = wAxiomLate.spawnBuilding('enemy', 'tech', 'upgrade', axEN.x - 120, axEN.y + 80, true);
  const fab = wAxiomLate.spawnBuilding('enemy', 'tech', 'military', axEN.x - 140, axEN.y - 20, true);
  wAxiomLate.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wAxiomLate, 0.05);
  assert.equal(bay.researching, 'timeBoost', 'Axiom AI researches Time Boost at Research Bay');
  wAxiomLate.upgrades.enemy.timeBoost = true;
  bay.researching = null;
  wAxiomLate.resources.enemy = 500;
  fab.queue = ['infantry'];
  wAxiomLate.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wAxiomLate, 0.05);
  assert.ok(wAxiomLate.timeBoost.enemy.stacks >= 1, 'Axiom AI spends banked resources on Time Boost in longer games');

  const wBioLate = RTSCore.createInitialWorld('tech', 'hard'); // Player=tech, AI=bio
  const bioEN = eNexusCoords(wBioLate);
  wBioLate.spawnBuilding('enemy', 'bio', 'evoChamber', bioEN.x - 140, bioEN.y + 70, true);
  wBioLate.resources.enemy = 500;
  wBioLate.ai.decisionTimer = 0;
  RTSCore.stepSimulation(wBioLate, 0.05);
  assert.ok(wBioLate.chitinEvo.enemy.clicks >= 1, 'Chitin AI spends banked resources on Evolution Spire in longer games');
});

test('Battle.net-style UID profile store: guest creation, collision avoidance, SHA-256 upgrade, case-insensitive login, and guest logout warning', () => {
  const backing = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    removeItem: (k: string) => { backing.delete(k); }
  };

  const store = RTSCore.createProfileStore(mockStorage, null);

  // Username validation: 3-16 alphanumeric only
  assert.equal(store.createGuest('ab').ok, false, 'Rejects username shorter than 3 chars');
  assert.equal(store.createGuest('Bad Name!').ok, false, 'Rejects spaces/symbols in username');
  assert.equal(store.createGuest('WayTooLongCommanderName123').ok, false, 'Rejects username longer than 16 chars');

  // Guest creation with deterministic RNG + collision avoidance on identical username
  const g1 = store.createGuest('Aaryn', () => 0.4821);
  assert.equal(g1.ok, true);
  assert.equal(g1.account.uid, 'Aaryn#4821');
  assert.equal(g1.account.status, 'guest');
  assert.equal(store.getActiveSession().uid, 'Aaryn#4821');

  const g2 = store.createGuest('Aaryn', () => 0.4821);
  assert.equal(g2.ok, true);
  assert.notEqual(g2.account.uid, g1.account.uid, 'Avoids 4-digit tag collisions for same username');

  // Restore g1 active session via logging out g2 (needs warning since g2 is guest!)
  const unconfirmedLogout = store.logout();
  assert.equal(unconfirmedLogout.ok, false);
  assert.equal(unconfirmedLogout.needsGuestWarning, true, 'Requires warning before logging out unsecured guest');
  assert.equal(store.logout({ confirmGuestLoss: true }).ok, true);
  assert.equal(store.getActiveSession(), null, 'Active session cleared after confirmed logout');

  // Trying to login to an unsecured guest UID returns helpful error
  const guestLoginAttempt = store.loginWithUid('Aaryn#4821', 'secret123');
  assert.equal(guestLoginAttempt.ok, false);
  assert.match(guestLoginAttempt.error, /Guest account without a password/i);

  // Recreate/load Aaryn#4821 via another store instance & add progress before upgrading to secured account
  const progAfterMatch = RTSCore.evaluateMatchProgress(g1.account, {
    won: true,
    faction: 'tech',
    difficulty: 'hard',
    isPvp: false,
    seconds: 210
  });
  store.saveProgress(g1.account.uid, progAfterMatch.account);

  // Upgrade Guest UID in-place to Secured with password (never storing plaintext)
  assert.equal(store.setPassword(g1.account.uid, '123').ok, false, 'Rejects password shorter than 4 chars');
  const upgraded = store.setPassword(g1.account.uid, 'Vanguard99!');
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.account.uid, 'Aaryn#4821', 'Preserves exact UID on password upgrade');
  assert.equal(upgraded.account.status, 'secured');
  assert.ok(upgraded.account.passwordHash && upgraded.account.passwordHash.length === 64, 'Stores SHA-256 hex digest');
  assert.notEqual(upgraded.account.passwordHash, 'Vanguard99!', 'Never stores plaintext password');
  assert.equal(upgraded.account.stats.wins, 1, 'Preserves match stats on upgrade');
  assert.equal(upgraded.account.achievements.hardModeMaster, true, 'Preserves achievements on upgrade');
  assert.ok(upgraded.account.unlockedSkins.tech.includes('hardMaster'), 'Preserves unlocked skins on upgrade');

  // Case-insensitive login validation & restoration
  assert.equal(store.loginWithUid('bad-format', 'Vanguard99!').ok, false);
  assert.equal(store.loginWithUid('Missing#9999', 'Vanguard99!').ok, false);
  assert.equal(store.loginWithUid('aaryn#4821', 'WrongPass').ok, false);

  const loginOk = store.loginWithUid('aArYn#4821', 'Vanguard99!');
  assert.equal(loginOk.ok, true, 'Allows case-insensitive Battle.net-style UID login');
  assert.equal(loginOk.account.uid, 'Aaryn#4821');
  assert.equal(loginOk.account.stats.wins, 1);
  assert.equal(loginOk.account.achievements.speedrunner, true);
  assert.equal(loginOk.account.achievements.hardModeMaster, true);

  // Secured accounts log out immediately without guest-loss warning
  assert.equal(store.logout().ok, true);
  assert.equal(store.getActiveSession(), null);
});

test('achievements and Hard Mode Master unlock alternate skins for both Axiom and Chitin', () => {
  const backing = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    removeItem: (k: string) => { backing.delete(k); }
  };
  const store = RTSCore.createProfileStore(mockStorage, null);
  let acc = store.createGuest('Kerrigan', () => 0.1337).account;

  // Match 1: Axiom Medium AI win at 420s -> First Blood only
  let res = RTSCore.evaluateMatchProgress(acc, { won: true, faction: 'tech', difficulty: 'medium', isPvp: false, seconds: 420 });
  acc = res.account;
  assert.equal(acc.achievements.firstBlood, true);
  assert.equal(acc.achievements.dualCommander, false);
  assert.equal(acc.achievements.speedrunner, false);
  assert.equal(acc.achievements.hardModeMaster, false);
  assert.deepEqual(acc.unlockedSkins.tech, ['default']);
  assert.deepEqual(acc.unlockedSkins.bio, ['default']);

  // Match 2: Chitin Hard AI win in 245s -> unlocks Dual Commander, Speedrunner, and Hard Mode Master (+ skins!)
  res = RTSCore.evaluateMatchProgress(acc, { won: true, faction: 'bio', difficulty: 'hard', isPvp: false, seconds: 245 });
  acc = res.account;
  assert.equal(acc.achievements.dualCommander, true, 'Win with both Axiom and Chitin unlocks Dual Commander');
  assert.equal(acc.achievements.speedrunner, true, 'Win under 5:00 (300s) unlocks Speedrunner');
  assert.equal(acc.achievements.hardModeMaster, true, 'Defeating Hard AI unlocks Hard Mode Master');
  assert.equal(res.newlyUnlockedSkins, true);
  assert.ok(acc.unlockedSkins.tech.includes('hardMaster'), 'Unlocks Void Violet Axiom skin');
  assert.ok(acc.unlockedSkins.bio.includes('hardMaster'), 'Unlocks Venom Emerald Chitin skin');

  // Equip alternate skins & persist settings
  acc = store.saveProgress(acc.uid, {
    ...acc,
    equippedSkins: { tech: 'hardMaster', bio: 'hardMaster' },
    settings: { muted: true, showHints: false, screenShake: false }
  });
  const reloaded = store.loadProgress(acc.uid);
  assert.equal(reloaded.equippedSkins.tech, 'hardMaster');
  assert.equal(reloaded.equippedSkins.bio, 'hardMaster');
  assert.equal(reloaded.settings.muted, true);
  assert.equal(reloaded.settings.showHints, false);
  assert.equal(reloaded.settings.screenShake, false);

  // Matches 3..10: Veteran at 10 completed matches (even losses count toward matchesPlayed)
  for (let m = 3; m <= 9; m++) {
    acc = RTSCore.evaluateMatchProgress(acc, { won: false, faction: 'tech', difficulty: 'easy', isPvp: false, seconds: 180 }).account;
    assert.equal(acc.achievements.veteran, false);
  }
  acc = RTSCore.evaluateMatchProgress(acc, { won: false, faction: 'bio', difficulty: 'easy', isPvp: false, seconds: 180 }).account;
  assert.equal(acc.stats.matchesPlayed, 10);
  assert.equal(acc.achievements.veteran, true, 'Completing 10 matches unlocks Veteran');
});

test('UI markup includes Access Gate, streamlined Main Menu, 1v1 Under Development hub, Boot Camp skin preview, Locker, Settings, and mobile Safari touch/copy guards', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // First-Launch Access Gate & minimalist Main Menu navigation order (1v1 -> Boot Camp -> Locker -> Settings)
  assert.ok(html.includes('id="screen-access-gate"'), 'Access gate modal exists');
  assert.ok(html.includes('id="btn-gate-guest"') && html.includes('id="btn-gate-login"'), 'Guest and UID login controls exist');
  const idx1v1 = html.indexOf('id="btn-menu-1v1"');
  const idxBoot = html.indexOf('id="btn-menu-bootcamp"');
  const idxLocker = html.indexOf('id="btn-menu-locker"');
  const idxSettings = html.indexOf('id="btn-menu-settings"');
  assert.ok(idx1v1 > 0 && idx1v1 < idxBoot && idxBoot < idxLocker && idxLocker < idxSettings, 'Main Menu stacks 1v1 above Boot Camp, Locker, and Settings');
  assert.ok(!html.includes('TACTICAL REAL-TIME STRATEGY'), 'Minimalist Main Menu removes old subtitle divider');
  assert.ok(!html.includes('id="main-profile-stats"'), 'Minimalist Main Menu removes stats subline under UID');

  // 1v1 Hub: Framed dark container card + 66% scrim + hides underlying Main Menu + Highlighted P2P/Leaderboard + toned-down single-line Under Development rows + minimalist Back
  assert.ok(html.includes('id="screen-1v1-dev"'), '1v1 hub screen exists');
  assert.ok(html.includes('border-radius: 22px;') && html.includes('rgba(6, 10, 16, 0.66)'), '1v1 modal renders framed rounded card over dimmed scrim');
  assert.ok(html.includes('#screen-start.is-obscured') && html.includes('body:has(#screen-1v1-dev:not([hidden])) #screen-start'), 'Main Menu text layer is hidden when 1v1 modal is open');
  assert.ok(html.includes('class="pvp-focal-btn" id="btn-open-multiplayer"') && html.includes('class="pvp-focal-btn" id="btn-open-leaderboard"'), 'P2P Room and Leaderboard use bright focal buttons');
  assert.ok(html.includes('Matchmaking (Unranked 1v1)'), 'Unranked Matchmaking row present');
  assert.ok(html.includes('Ranked (RP Ladder)'), 'Ranked RP Ladder row present');
  assert.ok(html.includes('Galactic War (IP Map)'), 'Galactic War IP Map row present');
  assert.ok(!html.includes('Competitive modes &amp; P2P custom lobby'), '1v1 submenu removes subtitle clutter');
  assert.ok(html.includes('id="btn-1v1-back" data-testid="btn-1v1-back">Back</button>'), '1v1 submenu uses minimalist Back text button');

  // Boot Camp skin preview, Locker, Settings, Set Password, and Guest Logout Warning
  assert.ok(html.includes('id="screen-bootcamp"') && html.includes('id="bootcamp-skin-canvas"'), 'Boot Camp includes live skin preview canvas');
  assert.ok(html.includes('id="screen-locker"') && html.includes('id="btn-locker-set-password"'), 'Locker includes Skins/Achievements and Guest upgrade button');
  assert.ok(html.includes('id="screen-settings"') && html.includes('id="btn-settings-set-password"') && html.includes('id="btn-settings-logout"'), 'Settings includes upgrade and logout actions');
  assert.ok(html.includes('id="screen-set-password"') && html.includes('id="screen-guest-logout-warn"'), 'Upgrade password and guest logout warning modals exist');

  // Alternate Hard Mode Master skin palettes & Safari copy fallback + mobile 48px touch targets
  assert.ok(html.includes('Void Violet Axiom') && html.includes('Venom Emerald Chitin'), 'Alternate Purple Axiom and Light-Green Chitin skins defined');
  assert.ok(html.includes("document.execCommand('copy')"), 'Mobile Safari textarea copy fallback implemented');
  assert.ok(html.includes('min-height: 48px;'), 'Mobile-first >= 48px thumb-friendly button sizing applied');
});

test('APP_VERSION single source of truth, compareVersions, and update meta checks work deterministically', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.equal(RTSCore.APP_VERSION, '0.4.9');
  assert.ok(html.includes(`<meta name="app-version" content="${RTSCore.APP_VERSION}" />`), 'HTML meta mirrors APP_VERSION');

  // compareVersions covers equal, older, newer, segment padding, and invalid/missing values
  assert.equal(RTSCore.compareVersions('0.4.0', '0.4.0'), 0);
  assert.equal(RTSCore.compareVersions('0.4', '0.4.0'), 0);
  assert.equal(RTSCore.compareVersions('0.4.0', '0.4.1'), -1);
  assert.equal(RTSCore.compareVersions('0.4.2', '0.4.1'), 1);
  assert.equal(RTSCore.compareVersions('0.10.0', '0.4.9'), 1);
  assert.equal(RTSCore.compareVersions('', '0.4.0'), null);
  assert.equal(RTSCore.compareVersions('0.4.0', null), null);
  assert.equal(RTSCore.compareVersions('v0.4.0', '0.4.0'), null);
  assert.equal(RTSCore.compareVersions('0.4.x', '0.4.0'), null);

  // Bumping meta app-version triggers updateAvailable = true even when script URLs don't change
  const sameHtml = '<html><head><meta name="app-version" content="0.4.0" /></head></html>';
  const bumpedHtml = '<html><head><meta name="app-version" content="0.4.1" /></head></html>';
  const sameRes = RTSCore.evaluateUpdateMetaAvailability('0.4.0', sameHtml);
  assert.equal(sameRes.updateAvailable, false);
  assert.equal(sameRes.remoteVersion, '0.4.0');
  const bumpedRes = RTSCore.evaluateUpdateMetaAvailability('0.4.0', bumpedHtml);
  assert.equal(bumpedRes.updateAvailable, true);
  assert.equal(bumpedRes.remoteVersion, '0.4.1');

  // Safe reload URL preserves ?room=CODE and attaches cache-bust _u
  const roomUrl = RTSCore.buildSafeUpdateReloadUrl('https://vanguard.example/?room=ab12', 'AB12', 1700000000000);
  assert.equal(roomUrl, 'https://vanguard.example/?room=AB12&_u=1700000000000');
  const cleanUrl = RTSCore.buildSafeUpdateReloadUrl('https://vanguard.example/', '', 1700000000001);
  assert.equal(cleanUrl, 'https://vanguard.example/?_u=1700000000001');
});

test('P2P version handshake gates match start and formats mismatch states accurately', () => {
  // Exact version match unlocks start
  const matchRes = RTSCore.evaluatePeerVersionCompatibility('0.4.0', '0.4.0', false);
  assert.equal(matchRes.versionState, 'match');
  assert.equal(matchRes.canSelfUpdate, false);
  assert.equal(
    RTSCore.canStartPvpMatch(
      { role: 'host', peerConnected: true, versionState: 'match', peerVersion: '0.4.0' },
      '0.4.0'
    ),
    true
  );

  // Local client older -> prompt Update Now
  const localOlder = RTSCore.evaluatePeerVersionCompatibility('0.4.0', '0.4.1', false);
  assert.equal(localOlder.versionState, 'mismatch');
  assert.equal(localOlder.reason, 'local_older');
  assert.equal(localOlder.canSelfUpdate, true);
  assert.equal(localOlder.message, "Update required — you're on v0.4.0, opponent is on v0.4.1.");

  // Peer older -> instruct opponent to update
  const peerOlder = RTSCore.evaluatePeerVersionCompatibility('0.4.1', '0.4.0', false);
  assert.equal(peerOlder.versionState, 'mismatch');
  assert.equal(peerOlder.reason, 'peer_older');
  assert.equal(peerOlder.canSelfUpdate, false);
  assert.equal(peerOlder.message, 'Opponent on older build (v0.4.0). Ask them to update to v0.4.1 to play.');

  // Missing / legacy / timed-out peer -> flagged as legacy mismatch
  const legacyPeer = RTSCore.evaluatePeerVersionCompatibility('0.4.0', '', true);
  assert.equal(legacyPeer.versionState, 'mismatch');
  assert.equal(legacyPeer.peerVersion, 'legacy');
  assert.equal(legacyPeer.canSelfUpdate, false);
  assert.equal(legacyPeer.message, 'Opponent on older build (vlegacy). Ask them to update to v0.4.0 to play.');

  // Non-numeric invalid version mismatch -> fallback banner with self-update
  const fallbackMismatch = RTSCore.evaluatePeerVersionCompatibility('0.4.0', 'dev-beta', false);
  assert.equal(fallbackMismatch.versionState, 'mismatch');
  assert.equal(fallbackMismatch.reason, 'invalid_mismatch');
  assert.equal(fallbackMismatch.canSelfUpdate, true);
  assert.equal(fallbackMismatch.message, 'Version mismatch (v0.4.0 vs vdev-beta). Both players must be on the same version.');

  // Host cannot start when checking, waiting, or mismatched
  assert.equal(
    RTSCore.canStartPvpMatch(
      { role: 'host', peerConnected: true, versionState: 'checking', peerVersion: null },
      '0.4.0'
    ),
    false
  );
  assert.equal(
    RTSCore.canStartPvpMatch(
      { role: 'host', peerConnected: true, versionState: 'mismatch', peerVersion: '0.4.1' },
      '0.4.0'
    ),
    false
  );

  // Guest START_MATCH validation refuses mismatched or missing version
  assert.equal(RTSCore.validateIncomingStartPayload({ version: '0.4.0' }, '0.4.0').ok, true);
  const badStart = RTSCore.validateIncomingStartPayload({ version: '0.3.9' }, '0.4.0');
  assert.equal(badStart.ok, false);
  assert.equal(badStart.compatibility.versionState, 'mismatch');
  assert.equal(RTSCore.validateIncomingStartPayload({}, '0.4.0').ok, false);
});

test('UI and P2P markup preserve minimalist Main Menu while adding version labels, update recovery, and handshake wiring', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // Single APP_VERSION constant mirrored in single <meta name="app-version">
  const headSection = html.slice(0, html.indexOf('</head>'));
  assert.equal((headSection.match(/<meta\s+name="app-version"/g) || []).length, 1, 'Exactly one <meta name="app-version"> tag exists in <head>');
  assert.equal((html.match(/const APP_VERSION\s*=/g) || []).length, 1, 'Exactly one APP_VERSION constant exists');

  // Main menu: no permanent version badge, bottom-right Update Ready button hidden by default
  const startScreenSection = html.slice(html.indexOf('id="screen-start"'), html.indexOf('id="screen-1v1-dev"'));
  assert.ok(!startScreenSection.includes('Build v') && !startScreenSection.includes('Version 0.'), 'Main Menu keeps no permanent version badge');
  assert.ok(startScreenSection.includes('id="btn-main-update-ready" data-testid="btn-main-update-ready" hidden>Update Ready</button>'), 'Main Menu includes hidden bottom-right Update Ready button');

  // Settings & 1v1 Custom Lobby version labels, default 'Up to date' status, and Update Ready button hidden until updateAvailable is true
  assert.ok(html.includes('id="settings-version-label"') && html.includes('id="btn-settings-check-update"') && html.includes('id="btn-settings-update-ready" data-testid="btn-settings-update-ready" hidden>Update Ready</button>'));
  assert.ok(html.includes('id="settings-update-status" style="margin-left:6px">· Up to date</span>'));
  assert.ok(html.includes('id="mp-local-version"') && html.includes('id="mp-version-banner"') && html.includes('id="btn-mp-update-now"'));

  // Safe update never clears localStorage or sessionStorage, posts SKIP_WAITING, and clears window.caches
  const updateFnStart = html.indexOf('async function performSafeUpdate');
  const updateFnEnd = html.indexOf('function openSettingsModal');
  const updateFnBody = html.slice(updateFnStart, updateFnEnd);
  assert.ok(updateFnBody.includes("type: 'SKIP_WAITING'"), 'Posts SKIP_WAITING to waiting service workers');
  assert.ok(updateFnBody.includes('window.caches.delete'), 'Clears browser Cache Storage');
  assert.ok(!updateFnBody.includes('localStorage.clear') && !updateFnBody.includes('sessionStorage.clear'), 'Never clears localStorage or sessionStorage');

  // P2P handshake action + 4s legacy timeout
  assert.ok(html.includes("makeAction('vhello')"), 'Registers dedicated Trystero vhello action');
  assert.ok(html.includes("type: 'VERSION_HELLO'"), 'Sends VERSION_HELLO handshake payload');
  assert.ok(html.includes('4000'), 'Includes 4-second handshake timeout for legacy peers');
});

test('enlarged map keeps generous edge clearance on all 4 resource clusters so GUI never cuts off nodes', () => {
  assert.ok(RTSCore.MAP_W >= 2960 && RTSCore.MAP_H >= 2260, 'Map is enlarged beyond 2600x1900');
  const w = RTSCore.createInitialWorld('tech', 'medium');
  for (const node of w.nodes) {
    const leftClear = node.x - node.radius;
    const rightClear = RTSCore.MAP_W - (node.x + node.radius);
    const topClear = node.y - node.radius;
    const bottomClear = RTSCore.MAP_H - (node.y + node.radius);
    assert.ok(leftClear >= 270, `Resource node ${node.id} left margin ${leftClear}px clears GUI`);
    assert.ok(rightClear >= 270, `Resource node ${node.id} right margin ${rightClear}px clears GUI/minimap`);
    assert.ok(topClear >= 270, `Resource node ${node.id} top margin ${topClear}px clears top HUD`);
    assert.ok(bottomClear >= 270, `Resource node ${node.id} bottom margin ${bottomClear}px clears bottom HUD/hotbar`);
  }
});

test('Update detection rejects false positives, enforces strict version comparison, and Access Gate prevents boot flash and stacked forms', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // HTML response validation guards against empty/error/non-HTML responses
  assert.equal(RTSCore.isValidUpdateHtmlResponse(''), false);
  assert.equal(RTSCore.isValidUpdateHtmlResponse('{"error":502}'), false);
  assert.equal(RTSCore.isValidUpdateHtmlResponse('<html><body>Not ready</body></html>'), false);
  assert.equal(RTSCore.isValidUpdateHtmlResponse('<!doctype html><html><head><title>App</title></head><body><script>console.log(1)</script></body></html>'), true);

  // Asset URL normalization strips ?query, #hash, and ignores dev/HMR/CDN URLs
  const sigAssetsA = RTSCore.collectSortedAssetUrlsFromHtml(
    '<html><head><link rel="stylesheet" href="/assets/app-123.css?v=1#top"><script src="/assets/main-abc.js?t=999"></script><script src="/@vite/client"></script><script src="https://esm.run/trystero/torrent"></script><script>inline()</script></head></html>'
  );
  const sigAssetsB = RTSCore.collectSortedAssetUrlsFromHtml(
    '<html><head><script src="/assets/main-abc.js"></script><link rel="stylesheet" href="/assets/app-123.css"></head></html>'
  );
  assert.deepEqual(Array.from(sigAssetsA), Array.from(sigAssetsB));

  // Strict <meta name="app-version"> checks prevent infinite Update Ready loops
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: Array.from(sigAssetsA), appVersion: '0.4.0' },
      { assetUrls: Array.from(sigAssetsB), appVersion: '0.4.0', matchesAppShell: true, isPreviewOrDev: true }
    ).updateAvailable,
    false
  );
  // Missing <meta name="app-version"> (e.g. preview wrapper/offline/redirect) returns false
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: [], appVersion: '0.4.0' },
      { assetUrls: ['s:/wrapper.js'], appVersion: null, matchesAppShell: true }
    ).updateAvailable,
    false
  );
  // Stale cached older version returns false (never triggers downgrade loop)
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: [], appVersion: '0.4.0' },
      { assetUrls: [], appVersion: '0.3.9', matchesAppShell: true }
    ).updateAvailable,
    false
  );
  // Strictly newer version triggers updateAvailable = true
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: [], appVersion: '0.4.0' },
      { assetUrls: [], appVersion: '0.4.1', matchesAppShell: true }
    ).updateAvailable,
    true
  );
  // Non-matching app shell HTML returns false
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: [], appVersion: '0.4.0' },
      { assetUrls: [], appVersion: '0.4.1', matchesAppShell: false }
    ).updateAvailable,
    false
  );
  // Fallback asset URL comparison only triggers when not preview/dev and appVersion intentionally omitted with matching shell
  assert.equal(
    RTSCore.evaluateUpdateSignatureAvailability(
      { assetUrls: ['s:/assets/main-111.js'], appVersion: '0.4.0' },
      { assetUrls: ['s:/assets/main-222.js'], appVersion: null, matchesAppShell: true, requireVersionMeta: false, isPreviewOrDev: false }
    ).updateAvailable,
    true
  );

  // Leftover _u and _chk query parameters stripped cleanly while preserving room invite param
  assert.equal(
    RTSCore.buildCleanUrlWithoutCacheBust('https://vanguard.example/?room=AB12&_u=1700000000000'),
    '/?room=AB12'
  );
  assert.equal(
    RTSCore.buildCleanUrlWithoutCacheBust('https://vanguard.example/?_u=1700000000000'),
    '/'
  );

  // Shared reactive state, Main Menu bottom-right Update Ready, and Settings controls
  assert.ok(html.includes("?_chk="), 'Fetch check uses _chk cache-bust param');
  assert.ok(html.includes("new DOMParser().parseFromString"), 'Parses fetched HTML with DOMParser');
  assert.ok(html.includes("visibilitychange") && html.includes("pageshow") && html.includes("120000"), 'Checks updates on boot, foreground wake, and 2-minute Main Menu interval');
  assert.ok(html.includes("window.history.replaceState"), 'Cleans up _u cache-bust param using history.replaceState');
  assert.ok(html.includes("controllerchange"), 'Awaits SW controllerchange with timeout fallback on update');
  assert.ok(html.includes("'Updating...'"), 'Shows Updating... and disables double-taps during update');
  assert.ok(html.includes("'Update Ready'") && html.includes("'Up to date'") && html.includes("'· Up to date'"), 'Settings displays concise inline update status text defaulting to Up to date');
  assert.ok(html.includes('id="btn-main-update-ready"') && html.includes('id="btn-settings-update-ready"'), 'Main Menu and Settings share reactive Update Ready controls');
  assert.ok(html.includes('right: calc(env(safe-area-inset-right) + 12px)') && html.includes('bottom: calc(env(safe-area-inset-bottom) + 12px)'), 'Main Menu Update Ready button uses safe-area bottom-right positioning');

  // Access Gate boot flash prevention & strict single-tab rendering
  assert.ok(html.includes('<body data-state="boot"'), 'Body boots into dark boot state before session resolution');
  assert.ok(html.includes('id="screen-access-gate" data-testid="screen-access-gate" aria-label="Commander Access Gate" hidden'), 'Access Gate starts hidden in HTML so logged-in users never see a flash');
  assert.ok(html.includes('[hidden] {\n      display: none !important;\n    }'), 'Global [hidden] rule prevents display:flex classes like .modal-actions from showing hidden tabs');
  const bootSectionStart = html.indexOf('window.__RTS_APP__');
  const setBodyStateIdx = html.indexOf("setBodyState('title')", bootSectionStart);
  const spriteInitIdx = html.indexOf('initUnitSpriteSheets();', bootSectionStart);
  assert.ok(bootSectionStart > 0 && setBodyStateIdx > bootSectionStart && spriteInitIdx > setBodyStateIdx, 'Synchronous activeProfile boot restores Main Menu before heavy sprite sheet generation');
  assert.ok(html.includes("guestPane.style.display = isGuest ? '' : 'none'") && html.includes("loginPane.style.display = isGuest ? 'none' : ''"), 'switchAccessGateTab strictly toggles only one form at a time');
});

test('48. Background AI skirmishes run silently in attract mode while preserving menu camera panning', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const w = RTSCore.createAttractBackgroundWorld();
  assert.equal(w.isAttractBg, true);

  const initialCombatUnits = w.entities.filter((e: any) => !e.dead && e.kind === 'unit' && e.role !== 'miner' && e.role !== 'builder');
  const initialPlayerUnits = initialCombatUnits.filter((e: any) => e.team === 'player');
  const initialEnemyUnits = initialCombatUnits.filter((e: any) => e.team === 'enemy');
  assert.ok(initialPlayerUnits.length >= 8 && initialEnemyUnits.length >= 8, 'Attract world seeds active Axiom and Chitin squads');
  assert.ok(w.entities.some((e: any) => e.kind === 'building' && e.team === 'player' && e.role === 'military'), 'Player military production building is seeded');
  assert.ok(w.entities.some((e: any) => e.kind === 'building' && e.team === 'enemy' && e.role === 'military'), 'Enemy military production building is seeded');

  let attacks = 0;
  let hits = 0;
  let killed = 0;
  const silentHooks = {
    localTeam: 'player',
    onAttack() { attacks++; },
    onProjectileHit() { hits++; },
    onEntityKilled() { killed++; }
  };

  // Step simulation for ~10 simulated seconds to ensure real fighting, projectiles, and wave reinforcement
  for (let i = 0; i < 200; i++) {
    RTSCore.stepAttractSkirmish(w, 0.05, silentHooks);
    RTSCore.stepSimulation(w, 0.05, silentHooks);
  }

  assert.equal(w.outcome, null, 'Background AI fights never end the match or set an outcome');
  assert.ok(attacks > 0 || hits > 0 || killed > 0, 'Background AI squads engage in live combat');

  // Verify buildings stay standing and combat squads stay replenished
  const buildings = w.entities.filter((e: any) => e.kind === 'building');
  assert.ok(buildings.length >= 6 && buildings.every((b: any) => !b.dead && b.hp > 0), 'Buildings remain alive during attract fights');
  const activeCombat = w.entities.filter((e: any) => !e.dead && e.kind === 'unit' && e.role !== 'miner' && e.role !== 'builder');
  assert.ok(activeCombat.some((u: any) => u.team === 'player') && activeCombat.some((u: any) => u.team === 'enemy'), 'Both teams maintain active combat units');

  // Verify exact camera panning mechanism and silent hooks in index.html
  assert.ok(
    html.includes('cam.x = (MAP_W - viewW) * (0.5 + 0.36 * Math.sin(sec * 0.14));') &&
    html.includes('cam.y = (MAP_H - viewH) * (0.5 + 0.36 * Math.cos(sec * 0.11));') &&
    html.includes('clampCamera();'),
    'Exact figure-8 panning mechanism is preserved'
  );
  assert.ok(
    html.includes('stepAttractSkirmish(world, dt, bgSimHooks);') &&
    html.includes('stepSimulation(world, dt, bgSimHooks);'),
    'Loop steps attract skirmishes using silent bgSimHooks'
  );
  const bgHooksStart = html.indexOf('const bgSimHooks = {');
  const bgHooksEnd = html.indexOf('let lastTime = performance.now();', bgHooksStart);
  const bgHooksBlock = html.slice(bgHooksStart, bgHooksEnd);
  assert.ok(!bgHooksBlock.includes('SoundFX') && !bgHooksBlock.includes('cam.shake') && !bgHooksBlock.includes('showGameOver'), 'bgSimHooks stays silent without audio, camera shake, or game-over popups');
});

test('49. P2P multiplayer aligns strictly to Trystero 0.27.0 API and renders live relay/peer/error diagnostics', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));

  // 1. Pinned 0.27.0 dependency & strategy helpers
  assert.equal(pkg.dependencies?.trystero, '0.27.0');
  assert.equal(RTSCore.P2P_APP_ID, 'vanguard-rift-rts-v1');
  assert.equal(RTSCore.P2P_STRATEGY, 'nostr');
  assert.equal(RTSCore.normalizeRoomCode('  ab12 '), 'AB12');
  assert.equal(RTSCore.formatTrysteroRoomId('  ab12 '), 'vr_AB12');

  // 2. Relay socket summarizer & peer metadata counter
  const relaySummary = RTSCore.summarizeRelaySockets(
    {
      'wss://relay.damus.io': { readyState: 1 },
      'wss://nos.lol': { readyState: 0 },
      'wss://relay.nostr.band': { readyState: 3 }
    },
    ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.nostr.band', 'wss://extra.relay']
  );
  assert.equal(relaySummary.open, 1);
  assert.equal(relaySummary.connecting, 1);
  assert.equal(relaySummary.closingOrClosed, 1);
  assert.equal(relaySummary.total, 3);
  assert.equal(relaySummary.defaultCount, 4);
  assert.ok(relaySummary.text.includes('1/3 open'));
  const idleSummary = RTSCore.summarizeRelaySockets({}, ['wss://a', 'wss://b', 'wss://c', 'wss://d', 'wss://e', 'wss://f']);
  assert.equal(idleSummary.text, '0/5 idle');

  const peerCount = RTSCore.countConnectedRoomPeers({
    peerA: { userId: 'u1', connection: { connectionState: 'connected' }, direct: true, hops: 0, roles: [] },
    peerB: { userId: 'u2', connection: { connectionState: 'closed' }, direct: true, hops: 0, roles: [] },
    peerC: { userId: 'u3', direct: false, hops: 1, roles: [] }
  });
  assert.equal(peerCount, 2, 'Counts non-closed/non-failed peer metadata objects');

  assert.equal(RTSCore.formatTrysteroError(new Error('socket failed'), 'joinRoom'), 'joinRoom: socket failed');
  assert.equal(RTSCore.formatTrysteroError(null, ''), 'none');

  // 3. Verify Trystero 0.27.0 API patterns in module bridge
  const bridgeIdx = html.indexOf("import { joinRoom, getRelaySockets, defaultRelayUrls } from 'trystero'");
  assert.ok(bridgeIdx > 0, 'Imports joinRoom, getRelaySockets, defaultRelayUrls from pinned trystero');
  const bridgeCode = html.slice(bridgeIdx);
  assert.ok(
    bridgeCode.includes("appId: APP_ID, identity: 'none'") && bridgeCode.includes('joinRoom(roomConfig, roomId)'),
    'Calls 2-arg joinRoom with identity: none for two-tab testing'
  );
  assert.ok(bridgeCode.includes('room.onError('), 'Subscribes to room.onError');
  assert.ok(bridgeCode.includes('{ replay: true }'), 'Passes { replay: true } to room.onPeerJoin');
  assert.ok(bridgeCode.includes('await existingRoom.leave()'), 'Awaits existingRoom.leave() before re-joining');
  assert.ok(bridgeCode.includes('room.getSelf()'), 'Calls async room.getSelf() instead of removed selfId');
  assert.ok(bridgeCode.includes('currentRoom.getPeers()'), 'Reads room.getPeers() metadata');
  assert.ok(bridgeCode.includes('.onMessage((data, ctx)'), 'Uses action.onMessage((data, ctx) => ...) instead of tuple destructuring');
  assert.ok(!bridgeCode.includes('] = currentRoom.makeAction'), 'No legacy tuple destructuring on makeAction()');

  // 4. Verify diagnostic UI & 1s polling interval inside P2P modal
  assert.ok(html.includes('id="mp-diag-box"'), 'Includes P2P diagnostics panel');
  assert.ok(html.includes('id="mp-diag-build"') && html.includes('id="mp-diag-relays"') && html.includes('id="mp-diag-peers"') && html.includes('id="mp-diag-error"'));
  assert.ok(html.includes('renderMultiplayerDiagnostics()') && html.includes('1000'), 'Polls diagnostics every 1s while lobby is open');
});

test('50. 1v1 P2P optimizations keep max-supply snapshots <16KB, gate sequences, dead-reckon smoothly, and tear down cleanly', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // 1. Constants match 10-12 Hz throttle, 64 KB buffer guard, 16 KB cap, 150 ms dead reckoning, and 20 ms load-shedding threshold
  assert.equal(RTSCore.NET_SNAPSHOT_INTERVAL_MS, 90);
  assert.equal(RTSCore.MAX_DATACHANNEL_BUFFERED_BYTES, 65536);
  assert.equal(RTSCore.MAX_RECURRING_SNAPSHOT_BYTES, 16384);
  assert.equal(RTSCore.GUEST_DEAD_RECKON_MAX_MS, 150);
  assert.equal(RTSCore.HOST_LOAD_SHED_THRESHOLD_MS, 20);

  // 2. Max-supply deathball (40 player + 40 enemy units + starting buildings) stays strictly under 16 KB on recurring ticks
  const hostWorld = RTSCore.createInitialWorld('tech', 'medium');
  hostWorld.isPvp = true;
  for (let i = 0; i < 40; i++) {
    const pU = hostWorld.spawnUnit('player', 'tech', i % 3 === 0 ? 'bruiser' : 'infantry', 500 + (i % 8) * 30, 800 + Math.floor(i / 8) * 30);
    pU.vx = 95;
    pU.vy = -12;
    pU.angle = 0.4;
    const eU = hostWorld.spawnUnit('enemy', 'bio', i % 3 === 0 ? 'bruiser' : 'sniper', 1400 + (i % 8) * 30, 900 + Math.floor(i / 8) * 30);
    eU.vx = -88;
    eU.vy = 15;
    eU.angle = -2.4;
  }

  const knownIds = new Set<number>();
  const initialSnap = RTSCore.serializeWorldSnapshot(hostWorld, { knownIds, seq: 1 });
  assert.ok(Array.isArray(initialSnap.sp) && initialSnap.sp.length >= 80, 'Initial snapshot includes one-shot spawn metadata');

  const recurringSnap = RTSCore.serializeWorldSnapshot(hostWorld, { knownIds, seq: 2 });
  assert.equal(recurringSnap.sp, undefined, 'Recurring snapshot omits static spawn metadata once entities are known');
  assert.ok(Array.isArray(recurringSnap.u) && recurringSnap.u.length >= 80, 'Recurring snapshot encodes all alive units');
  for (const row of recurringSnap.u) {
    assert.ok(Array.isArray(row) && row.every((v: unknown) => typeof v === 'number' && Number.isInteger(v)), 'Unit tuple uses rounded integers only');
  }
  const recurringBytes = JSON.stringify(recurringSnap).length;
  assert.ok(recurringBytes < RTSCore.MAX_RECURRING_SNAPSHOT_BYTES, `80-unit recurring snapshot is ${recurringBytes} bytes (< 16384)`);

  // 3. Guest applies one-shot spawn metadata + recurring tuples accurately and rejects stale sequences
  const guestWorld = RTSCore.createInitialWorld('tech', 'medium');
  guestWorld.entities = [];
  RTSCore.applySpawnMetadata(guestWorld, initialSnap.sp);
  assert.equal(guestWorld.entities.length, hostWorld.entities.length, 'Guest creates all units/buildings from one-shot spawn metadata');

  RTSCore.applyWorldSnapshot(guestWorld, recurringSnap, { interpolate: false, nowMs: 1000 });
  assert.equal(guestWorld._lastAppliedSnapSeq, 2);
  const trackedId = hostWorld.entities.find((e: any) => e.kind === 'unit').id;
  const hostUnit = hostWorld.entities.find((e: any) => e.id === trackedId);
  hostUnit.x += 120;
  const newerSnap = RTSCore.serializeWorldSnapshot(hostWorld, { knownIds, seq: 3 });
  RTSCore.applyWorldSnapshot(guestWorld, newerSnap, { interpolate: false, nowMs: 1100 });
  const guestUnit = guestWorld.entities.find((e: any) => e.id === trackedId);
  const expectedNewX = Math.round(hostUnit.x);
  assert.equal(guestUnit.x, expectedNewX);

  // Stale out-of-order seq=2 must be discarded and never rewind guest position
  assert.equal(RTSCore.shouldApplySnapshotSeq(guestWorld, 2), false);
  RTSCore.applyWorldSnapshot(guestWorld, recurringSnap, { interpolate: true, nowMs: 1200 });
  assert.equal(guestWorld._lastSnapRejected, true);
  assert.equal(guestWorld._lastAppliedSnapSeq, 3);
  assert.equal(guestUnit.x, expectedNewX, 'Out-of-order stale snapshot never rewinds unit position');

  // 4. Guest dead-reckoning smoothly interpolates & extrapolates velocity capped at 150 ms
  guestUnit.x = 100;
  guestUnit.y = 200;
  guestUnit._netTargetX = 140;
  guestUnit._netTargetY = 200;
  guestUnit._netVx = 100;
  guestUnit._netVy = 0;
  guestUnit._netRecvTime = 1000;
  RTSCore.stepGuestInterpolation(guestWorld, 0.05, 1100); // 100ms elapsed -> goal 140 + 100*0.1 = 150
  assert.ok(guestUnit.x > 100 && guestUnit.x < 150, 'Guest unit smoothly lerps toward extrapolated target');
  const after100ms = guestUnit.x;
  guestUnit.x = 100;
  RTSCore.stepGuestInterpolation(guestWorld, 0.05, 2000); // 1000ms elapsed -> extrapolation clamped to 150ms -> goal 155
  const clampedGoal = 140 + 100 * 0.15;
  const expectedXAtCap = 100 + (clampedGoal - 100) * (1 - Math.exp(-16 * 0.05));
  assert.ok(Math.abs(guestUnit.x - expectedXAtCap) < 0.01 && after100ms > 100, 'Extrapolation caps strictly at 150 ms');

  // 5. Adaptive particle load shedding halves cosmetic particles when host sim tick > 20 ms
  assert.equal(RTSCore.computeAdaptiveParticleCount(10, 12), 10);
  assert.equal(RTSCore.computeAdaptiveParticleCount(10, 24.5), 5);
  assert.equal(RTSCore.computeAdaptiveParticleCount(3, 25), 1);

  // 6. Verify 64 KB DataChannel bufferedAmount guard, clean rematch teardown, and Settings perf overlay (Off by default)
  assert.ok(html.includes('MAX_DC_BUFFER_BYTES = 65536') && html.includes('maxBuf > MAX_DC_BUFFER_BYTES'), 'Skips recurring snapshots when DataChannel bufferedAmount > 64 KB');
  assert.ok(html.includes("makeAction('event')") && html.includes("type: 'spawns'"), 'Sends critical spawn/kill/gameover events on reliable event action');
  assert.ok(html.includes('cancelAnimationFrame(loopRafId)') && html.includes('clearMatchTimers()') && html.includes('teardownMatchSession'), 'Explicitly cancels RAF loops, timers, and clears match state across rematches');
  assert.ok(html.includes('id="btn-setting-perf"') && html.includes('aria-pressed="false">Off</button>'), 'Perf overlay Settings toggle exists and defaults to Off');
  assert.ok(html.includes('id="pvp-perf-overlay" data-testid="pvp-perf-overlay" hidden'), 'Perf overlay HUD element exists and starts hidden');
  assert.ok(html.includes('showPerfOverlay: false'), 'Default account profile sets showPerfOverlay to false');
});

test('51. v0.4.4+ preserves touch-safe Discord links, renames Picking It Up, adds 25-win Veteran achievement & Veteran skins', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // 1. Discord invite constant, standard <a target="_blank" rel="noopener noreferrer"> links, zero window.open
  assert.equal(RTSCore.DISCORD_INVITE_URL, 'https://discord.gg/TvgEtcbYyQ');
  assert.ok(!html.includes('window.open('), 'Never uses window.open for Discord links');
  assert.ok(
    html.includes('id="settings-discord-link"') &&
    html.includes('href="https://discord.gg/TvgEtcbYyQ"') &&
    html.includes('target="_blank"') &&
    html.includes('rel="noopener noreferrer"'),
    'Settings Discord anchor uses standard target=_blank rel=noopener noreferrer'
  );
  assert.ok(
    html.includes('id="mp-discord-link"') &&
    html.includes('href="https://discord.gg/TvgEtcbYyQ"') &&
    html.includes('target="_blank"') &&
    html.includes('rel="noopener noreferrer"') &&
    html.includes('Need an opponent?') &&
    html.includes('Find matches on Discord'),
    '1v1 P2P Multiplayer modal includes Discord opponent link'
  );
  assert.ok(
    html.includes('.settings-discord-link') &&
    html.includes('pointer-events: auto;') &&
    html.includes('touch-action: manipulation;'),
    'Discord links preserve mobile touch-safe pointer-events and touch-action'
  );

  // 2. Achievement definitions: id 'veteran' renamed to 'Picking It Up', new 'veteranWins' -> 'Veteran' at 25 wins
  const pickingUpDef = RTSCore.ACHIEVEMENT_DEFS.find((d: any) => d.id === 'veteran');
  const veteranDef = RTSCore.ACHIEVEMENT_DEFS.find((d: any) => d.id === 'veteranWins');
  assert.ok(pickingUpDef && pickingUpDef.name === 'Picking It Up' && pickingUpDef.target === 10, 'Existing 10-match id veteran renamed to Picking It Up');
  assert.ok(veteranDef && veteranDef.name === 'Veteran' && veteranDef.target === 25, 'New Veteran achievement unlocks at 25 wins');

  // 3. Preserves existing localStorage keys and retroactively unlocks Veteran + skins on load when wins >= 25
  assert.ok(html.includes("PROFILE_ACCOUNTS_KEY = 'vanguard_rift_accounts_v1'") && html.includes("PROFILE_ACTIVE_UID_KEY = 'vanguard_rift_active_uid_v1'"));
  const memMap = new Map<string, string>();
  const mockStorage = {
    getItem(k: string) { return memMap.has(k) ? memMap.get(k)! : null; },
    setItem(k: string, v: string) { memMap.set(k, v); },
    removeItem(k: string) { memMap.delete(k); }
  };
  const legacyUid = 'commander#0025';
  memMap.set('vanguard_rift_active_uid_v1', legacyUid);
  memMap.set('vanguard_rift_accounts_v1', JSON.stringify({
    [legacyUid]: {
      uid: 'Commander#0025',
      normalizedUid: legacyUid,
      username: 'Commander',
      status: 'guest',
      stats: { matchesPlayed: 30, wins: 25, losses: 5, axiomWins: 25, chitinWins: 0, hardAiWins: 0, fastestWinSeconds: 320 },
      achievements: { firstBlood: true, dualCommander: false, speedrunner: false, hardModeMaster: false, veteran: true },
      unlockedSkins: { tech: ['default'], bio: ['default'] },
      equippedSkins: { tech: 'default', bio: 'default' }
    }
  }));
  const store = RTSCore.createProfileStore(mockStorage);
  const loaded = store.getActiveSession();
  assert.equal(loaded.achievements.veteran, true, 'Preserves Picking It Up progress');
  assert.equal(loaded.achievements.veteranWins, true, 'Retroactively unlocks Veteran on load when wins >= 25');
  assert.ok(loaded.unlockedSkins.tech.includes('veteran') && loaded.unlockedSkins.bio.includes('veteran'), 'Retroactively grants Veteran skins for both factions');

  // 4. 25th win via evaluateMatchProgress unlocks Veteran + skins immediately & showGameOver guards double-counting
  const created = store.createGuest('Tester');
  assert.ok(created.ok);
  let rec = store.saveProgress(created.account.uid, { stats: { matchesPlayed: 24, wins: 24, axiomWins: 24 } });
  const win25 = RTSCore.evaluateMatchProgress(rec, { won: true, faction: 'tech', difficulty: 'medium', isPvp: false, seconds: 420 });
  assert.equal(win25.account.stats.wins, 25);
  assert.equal(win25.account.achievements.veteran, true);
  assert.equal(win25.account.achievements.veteranWins, true);
  assert.equal(win25.newlyUnlockedVeteranSkins, true);
  assert.ok(win25.newlyUnlocked.some((d: any) => d.id === 'veteranWins' && d.name === 'Veteran'));
  assert.ok(html.includes('_matchProgressRecorded'), 'showGameOver guards against double-counting match progress');

  // 5. Veteran skin defs, persistence, safe default fallback, and pre-computed palettes (no ctx.filter)
  assert.equal(RTSCore.SKIN_DEFS.tech.veteran?.name, 'Veteran');
  assert.equal(RTSCore.SKIN_DEFS.bio.veteran?.name, 'Veteran');
  assert.equal(RTSCore.SKIN_DEFS.tech.veteran?.unlockRequirement, 'Veteran achievement (25 wins)');

  // Locked or invalid skin falls back safely to default
  const freshGuest = store.createGuest('Rookie').account;
  assert.equal(RTSCore.resolveEquippedSkinId({ ...freshGuest, equippedSkins: { tech: 'veteran', bio: 'nonexistent' } }, 'tech'), 'default');
  assert.equal(RTSCore.resolveEquippedSkinId({ ...freshGuest, equippedSkins: { tech: 'veteran', bio: 'nonexistent' } }, 'bio'), 'default');

  // Unlocked Veteran skin equips & persists in store
  const savedVet = store.saveProgress(loaded.uid, { equippedSkins: { tech: 'veteran', bio: 'veteran' } });
  assert.equal(RTSCore.resolveEquippedSkinId(savedVet, 'tech'), 'veteran');
  assert.equal(RTSCore.resolveEquippedSkinId(savedVet, 'bio'), 'veteran');
  assert.equal(store.loadProgress(loaded.uid).equippedSkins.tech, 'veteran');
  assert.equal(store.loadProgress(loaded.uid).equippedSkins.bio, 'veteran');

  // Pre-computed desaturated palettes exist for buildings & unit sprite sheets without runtime ctx.filter
  assert.ok(html.includes("if (skinId === 'veteran')") && html.includes('bakeFactionPaletteSheets(') && html.includes("'_veteran'"));
  assert.ok(!html.includes('ctx.filter'), 'Zero runtime ctx.filter used for skin rendering');
});

test('52. v0.4.5 delivers P2P Global Chat (menus-only, Discord in Settings), smart 2-per-patch Harvester spreading, and 0.85x harvest speed', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));

  // 1. Version alignment across package.json, HTML meta/labels, and RTSCore
  assert.equal(pkg.version, '0.4.9');
  assert.equal(RTSCore.APP_VERSION, '0.4.9');
  assert.ok(html.includes('<meta name="app-version" content="0.4.9" />'));
  assert.ok(html.includes('id="settings-version-label" data-testid="settings-version-label">Version 0.4.9</span>'));
  assert.ok(html.includes('id="mp-local-version" data-testid="mp-local-version">Build v0.4.9</div>'));

  // 2. Global Chat UI placement & Discord moved to Settings
  const startSection = html.slice(html.indexOf('id="screen-start"'), html.indexOf('id="screen-1v1-dev"'));
  assert.ok(startSection.includes('id="btn-main-global-chat"') && startSection.includes('id="main-chat-unread-dot"'), 'Main Menu bottom-left hosts Global Chat button + unread dot');
  assert.ok(!startSection.includes('id="main-discord-link"'), 'Discord link moved off Main Menu into Settings');
  assert.ok(html.includes('id="settings-discord-link"') && html.includes('id="btn-1v1-global-chat"') && html.includes('id="btn-mp-global-chat"'));
  assert.ok(html.includes('id="screen-global-chat"') && html.includes('id="btn-chat-share-room"'), 'Global Chat drawer includes Share Room Code action');

  // 3. Global Chat presence lifecycle, Trystero static room, 40-msg deduplicated buffer, guardrails & room code chips
  assert.equal(RTSCore.GLOBAL_CHAT_ROOM_ID, 'vanguard-rift-global-chat');
  assert.equal(RTSCore.GLOBAL_CHAT_MAX_MESSAGES, 40);
  assert.equal(RTSCore.GLOBAL_CHAT_MAX_LEN, 180);
  assert.equal(RTSCore.GLOBAL_CHAT_COOLDOWN_MS, 1500);
  assert.equal(RTSCore.shouldGlobalChatBeActive('title'), true);
  assert.equal(RTSCore.shouldGlobalChatBeActive('playing'), false);
  assert.equal(RTSCore.shouldGlobalChatBeActive('paused'), false);
  assert.equal(RTSCore.shouldGlobalChatBeActive('access'), false);
  assert.equal(RTSCore.formatGlobalChatOnlineBadge(2, true), 'GLOBAL CHAT · 3 ONLINE');

  assert.equal(RTSCore.validateGlobalChatInput('   ', 2000, 0).ok, false, 'Trims empty messages');
  assert.equal(RTSCore.validateGlobalChatInput('hi', 2500, 2000).reason, 'cooldown', 'Enforces 1.5s send cooldown');
  const longCheck = RTSCore.validateGlobalChatInput('x'.repeat(240), 5000, 2000);
  assert.equal(longCheck.ok, true);
  assert.equal(longCheck.text.length, 180, 'Clamps message text to 180 characters');

  const buf = RTSCore.createGlobalChatBuffer(40);
  for (let i = 1; i <= 45; i++) {
    buf.addMessage({ id: `m${i}`, sender: `Cmdr#${i}`, text: `msg ${i}`, ts: 1000 + i });
  }
  assert.equal(buf.size(), 40, 'Maintains rolling 40-message buffer');
  assert.equal(buf.getMessages()[0].id, 'm6');
  assert.equal(buf.addBatch([
    { id: 'm45', sender: 'Cmdr#45', text: 'dup', ts: 1045 },
    { id: 'm46', sender: 'Cmdr#46', text: 'Join room AB34', ts: 1046 }
  ]), 1, 'Deduplicates history sync batch by unique message id');
  assert.equal(buf.size(), 40);

  const codes = RTSCore.extractRoomCodesFromChatText('Join room AB34 or X7K9 right now (not ABCD word)');
  assert.deepEqual(Array.from(codes.map((c: any) => c.code)), ['AB34', 'X7K9']);

  // Verify plain-text DOM rendering & Trystero chat actions in index.html
  const chatUiSection = html.slice(html.indexOf('function appendChatTextWithRoomChips'), html.indexOf('async function renderLeaderboardModal'));
  assert.ok(!chatUiSection.includes('innerHTML'), 'Global Chat renders strictly as plain text nodes (zero innerHTML)');
  assert.ok(html.includes("makeAction('gchat')") && html.includes("makeAction('gsyncreq')") && html.includes("makeAction('gsyncres')"));
  assert.ok(html.includes("actionObj.send(data, { target: targetPeerId })"), 'Targeted Trystero 0.27.0 history sync send passes { target }');

  // 4. Smart 2-per-patch Harvester auto-spreading within 420px local cluster (Axiom & Chitin)
  assert.equal(RTSCore.HARVESTER_LOCAL_CLUSTER_RADIUS, 420);
  assert.equal(RTSCore.HARVESTER_MAX_PER_PATCH, 2);
  assert.equal(RTSCore.HARVESTER_REASSIGN_COOLDOWN, 1.75);
  assert.equal(RTSCore.HARVEST_SPEED_MULTIPLIER, 0.85);

  (['tech', 'bio'] as const).forEach((fac: 'tech' | 'bio') => {
    const w = RTSCore.createInitialWorld(fac, 'medium');
    const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
    const mIds: number[] = [];
    w.entities.filter((e: any) => e.team === 'player' && e.role === 'miner').forEach((m: any) => mIds.push(m.id));
    for (let i = 0; i < 4; i++) {
      const m = w.spawnUnit('player', fac, 'miner', nexus.x - 30 + i * 18, nexus.y + 30, w.upgrades.player);
      m.order = 'harvest';
      RTSCore.rebalanceHarvesterPatch(w, m, nexus);
      mIds.push(m.id);
    }
    assert.equal(mIds.length, 6);

    const clusterCounts = RTSCore.getTeamActiveMineNodeIds(w, 'player', -1);
    const localIds = new Set(RTSCore.getLocalClusterNodes(w, nexus.x, nexus.y).map((n: any) => n.id));
    for (const [nodeId, cnt] of clusterCounts.entries()) {
      assert.ok(localIds.has(nodeId), `Harvester assigned strictly inside local 420px cluster (${fac})`);
      assert.ok(cnt >= 1 && cnt <= 2, `Each local patch has 1-2 harvesters (${fac}, got ${cnt})`);
    }
    assert.equal(clusterCounts.size, 4, `6 harvesters distribute across all 4 base patches as [2,2,1,1] (${fac})`);

    // Ordering miner onto a non-mining move clears its patch reservation
    const testMiner = w.entities.find((e: any) => e.id === mIds[0]);
    RTSCore.applyRemoteCommand(w, 'player', { type: 'unitOrder', order: 'move', unitIds: [testMiner.id], x: nexus.x + 200, y: nexus.y + 200 });
    assert.equal(testMiner.assignedPatchId, null, 'Non-mining move command clears assignedPatchId');
    assert.equal(testMiner.harvestNodeId, null, 'Non-mining move command clears harvestNodeId');
  });

  // Anti-ping-pong cooldown prevents thrashing when all local patches already hold 1-2 miners
  const wCool = RTSCore.createInitialWorld('tech', 'easy');
  const nexusCool = wCool.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const mExtra = wCool.spawnUnit('player', 'tech', 'miner', nexusCool.x, nexusCool.y, wCool.upgrades.player);
  const firstNode = wCool.nodes.find((n: any) => n.ownerTeam === 'player');
  mExtra.order = 'harvest';
  mExtra.harvestState = 'harvesting';
  mExtra.assignedPatchId = firstNode.id;
  mExtra.harvestNodeId = firstNode.id;
  mExtra.patchReassignCooldown = 1.5;
  assert.equal(RTSCore.rebalanceHarvesterPatch(wCool, mExtra, nexusCool), firstNode, 'Respects reassign cooldown before jumping patches');

  // 5. Harvest speed reduced by 15% (duration scales up by 1 / 0.85)
  const wSpeed = RTSCore.createInitialWorld('tech', 'easy');
  const minerSpeed = wSpeed.entities.find((e: any) => e.team === 'player' && e.role === 'miner');
  const targetNode = wSpeed.nodes.find((n: any) => n.id === minerSpeed.assignedPatchId);
  minerSpeed.x = targetNode.x + 10;
  minerSpeed.y = targetNode.y;
  minerSpeed.harvestState = 'mining';
  minerSpeed.harvestTimer = 1.0;
  RTSCore.stepSimulation(wSpeed, 1.0);
  // Under 0.85x harvest speed, 1.0s step only consumes 0.85s of harvestTimer so miner is still mining (0.15s left)
  assert.equal(minerSpeed.harvestState, 'mining', 'Harvesting runs at 0.85x speed (15% slower gathering)');
  assert.ok(Math.abs(minerSpeed.harvestTimer - 0.15) < 0.01);

  // 6. Settings menu matches minimalist Start Menu layout over opaque background while keeping bordered username container
  const settingsSection = html.slice(html.indexOf('id="screen-settings"'), html.indexOf('id="screen-set-password"'));
  assert.ok(settingsSection.includes('class="settings-minimal-stage"') && settingsSection.includes('class="settings-clean-list"'));
  assert.ok(settingsSection.includes('class="profile-bar"') && settingsSection.includes('id="settings-profile-uid"'));
  assert.ok(html.includes('#screen-settings {\n      background: #070b12;'), 'Settings overlay keeps opaque dark background');
});

test('53. v0.4.6 surfaces Play vs. AI on Main Menu, completely removes all hints/tutorial UI/settings/code, and stamps v0.4.6', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));

  // 1. Version stamp v0.4.9
  assert.equal(pkg.version, '0.4.9');
  assert.equal(RTSCore.APP_VERSION, '0.4.9');
  assert.ok(html.includes('<meta name="app-version" content="0.4.9" />'));
  assert.ok(html.includes('id="settings-version-label" data-testid="settings-version-label">Version 0.4.9</span>'));
  assert.ok(html.includes('id="mp-local-version" data-testid="mp-local-version">Build v0.4.9</div>'));
  assert.ok(html.includes('id="mp-diag-build" data-testid="mp-diag-build">Build: v0.4.9'));

  // 2. Top-level "Play vs. AI" alongside "1v1", routed directly to solo skirmish setup with no redundant Boot Camp label
  const startSection = html.slice(html.indexOf('id="screen-start"'), html.indexOf('id="screen-1v1-dev"'));
  assert.ok(startSection.includes('id="btn-menu-1v1" data-testid="btn-menu-1v1">1v1</button>'), 'Main Menu labels 1v1 button as 1v1');
  assert.ok(startSection.includes('id="btn-menu-bootcamp" data-testid="btn-menu-bootcamp">Play vs. AI</button>'), 'Main Menu surfaces top-level Play vs. AI button');
  assert.ok(!startSection.includes('Boot Camp'), 'Removes redundant Boot Camp label from Main Menu');

  const soloSetupSection = html.slice(html.indexOf('id="screen-bootcamp"'), html.indexOf('id="screen-locker"'));
  assert.ok(soloSetupSection.includes('<h2 class="modal-title">Play vs. AI</h2>'), 'Solo skirmish modal titled Play vs. AI');
  assert.ok(soloSetupSection.includes('id="diff-hard"') && soloSetupSection.includes('id="pick-tech"') && soloSetupSection.includes('id="pick-bio"'), 'Keeps difficulty selector (including Hard AI) and Axiom/Chitin selection intact');
  assert.ok(!soloSetupSection.includes('Boot Camp'), 'Removes redundant Boot Camp title from solo setup modal');

  // 3. Complete removal of in-match hint overlays, hint CSS, Settings row, Pause toggle, and JS logic while keeping start-menu controls display
  assert.ok(!html.includes('id="bottom-hint"') && !html.includes('.bottom-hint'), 'Removes in-match bottom-hint DOM and CSS');
  assert.ok(!html.includes('id="btn-hide-hints"') && !html.includes('.bottom-hint-hide-btn'), 'Removes Hide Hints button DOM and CSS');
  assert.ok(startSection.includes('class="start-controls-hint"'), 'Keeps controls display on the starting menu');
  assert.ok(!html.includes('id="btn-setting-hints"') && !html.includes('Touch Hints'), 'Removes Touch Hints row from Settings');
  assert.ok(!html.includes('id="btn-pause-hints"') && !html.includes('Show Hints'), 'Removes Show Hints button from Pause Menu');
  assert.ok(!html.includes('getShowHintsEnabled') && !html.includes('setShowHintsEnabled') && !html.includes('SHOW_HINTS_FALLBACK_KEY'), 'Removes runtime hint state helpers and listeners');
});

test('54. v0.4.8 delivers 15-step interactive auto-pausing tutorial for Axiom & Chitin with dynamic faction config, SVG spotlight, watchdogs, ghost drag, and tooltip placement', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));

  // 1. Version 0.4.9 & DOM/overlay wiring
  assert.equal(pkg.version, '0.4.9');
  assert.equal(RTSCore.APP_VERSION, '0.4.9');
  assert.equal(RTSCore.EASY_GUIDE_STEPS.length, 15);
  assert.equal(RTSCore.EASY_GUIDE_HARVESTER_IDLE_SECONDS, 3);
  assert.equal(RTSCore.EASY_GUIDE_MIL_IDLE_SECONDS, 5);
  assert.equal(RTSCore.EASY_GUIDE_STORAGE_KEY, 'vanguard_rift_easy_guide_v1');

  assert.ok(html.includes('id="guide-spotlight"') && html.includes('id="guide-spotlight-mask"'), 'SVG cutout spotlight mask exists');
  assert.ok(html.includes('rgba(0, 0, 0, 0.72)') && html.includes('id="guide-spotlight-ring"'), '0.72 dimmed backdrop & pulsing spotlight ring exist');
  assert.ok(html.includes('id="guide-tooltip"') && html.includes('id="btn-guide-next"'), 'Smart tooltip card & Next button exist');
  assert.ok(html.includes('id="btn-guide-skip"'), 'Unobtrusive Skip Tutorial button exists');
  assert.ok(html.includes('if (!pvpPausedByDisconnect && !isGuidePaused)'), 'Simulation loop freezes simulation/AI/timers while paused');

  // 2. Dynamic faction tutorial config (Axiom & Chitin)
  const techCfg = RTSCore.TUTORIAL_FACTION_CONFIG.tech;
  assert.equal(techCfg.nexus, 'Command Core');
  assert.equal(techCfg.harvester, 'Drone');
  assert.equal(techCfg.builder, 'Engineer');
  assert.equal(techCfg.fab, 'War Fab');
  assert.equal(techCfg.macroLabel, 'Fabs');
  assert.deepEqual(Array.from(techCfg.unitTour.map((u: any) => u.name)), ['Trooper', 'Vanguard', 'Railshot']);

  const bioCfg = RTSCore.TUTORIAL_FACTION_CONFIG.bio;
  assert.equal(bioCfg.nexus, 'Brood Heart');
  assert.equal(bioCfg.harvester, 'Scavenger');
  assert.equal(bioCfg.builder, 'Weaver');
  assert.equal(bioCfg.fab, 'Marrow Pit');
  assert.equal(bioCfg.macroLabel, 'Pits');
  assert.deepEqual(Array.from(bioCfg.unitTour.map((u: any) => u.name)), ['Skitterer', 'Juggernaut', 'Venomspitter', 'Scout']);

  // 3. Scope: strictly Easy AI only (never Medium, Hard, or PvP)
  for (const mode of [
    { diff: 'medium', isPvp: false },
    { diff: 'hard', isPvp: false },
    { diff: 'easy', isPvp: true }
  ] as const) {
    const w = RTSCore.createInitialWorld('tech', mode.diff, { isPvp: mode.isPvp });
    const g = RTSCore.createEasyAiGuideState(true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.active, false, `Guide stays inactive for diff=${mode.diff}, pvp=${mode.isPvp}`);
    assert.equal(g.paused, false);
  }

  // 4. Full 15-step progression for BOTH factions (Axiom & Chitin)
  for (const fac of ['tech', 'bio'] as const) {
    const tCfg = RTSCore.TUTORIAL_FACTION_CONFIG[fac];
    const w = RTSCore.createInitialWorld(fac, 'easy');
    const nexus = w.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
    const enemyNexus = w.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
    const miner0 = w.entities.find((e: any) => e.team === 'player' && e.role === 'miner');
    const g = RTSCore.createEasyAiGuideState(true);

    // Step 1: INTRO_NEXUS
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'INTRO_NEXUS');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.type, 'entity');
    assert.equal(g.spotlight.entityId, nexus.id);
    assert.ok(g.tooltip.body.includes(tCfg.nexus), `${fac} Step 1 mentions ${tCfg.nexus}`);

    // Tap Nexus -> Step 2: INTRO_HARVESTER
    w.selectedIds = [nexus.id];
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'INTRO_HARVESTER');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.entityId, miner0.id);
    assert.equal(g.tooltip.hasNext, true);
    assert.ok(g.tooltip.body.includes(tCfg.harvester));

    // Continue -> Step 3: SELECT_NEXUS_FOR_HARVESTERS (deselects Nexus first)
    assert.equal(RTSCore.advanceEasyAiGuideStep(g, w), true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'SELECT_NEXUS_FOR_HARVESTERS');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.entityId, nexus.id);

    // Tap Nexus -> Step 4: TRAIN_HARVESTERS_TO_FULL
    w.selectedIds = [nexus.id];
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'TRAIN_HARVESTERS_TO_FULL');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.type, 'cmd');
    assert.equal(g.spotlight.cmd, 'train-miner');

    // Queue 1st Harvester -> unpauses immediately
    w.resources.player = 400;
    assert.equal(RTSCore.queueUnitTraining(w, nexus, 'miner').ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.paused, false);
    assert.equal(g.idleTimer, 0);

    // Complete queued Harvester -> 2.9s stays unpaused, 3.0s idle auto-pauses (3s watchdog)
    nexus.queue = [];
    RTSCore.stepEasyAiGuideState(g, w, 2.9);
    assert.equal(g.paused, false, 'Under 3s harvester idle stays unpaused');
    RTSCore.stepEasyAiGuideState(g, w, 0.2);
    assert.equal(g.paused, true, '3s harvester idle triggers pause');
    assert.ok(g.tooltip.body.includes(tCfg.harvesterPlural));

    // Queue another Harvester -> unpauses cleanly
    assert.equal(RTSCore.queueUnitTraining(w, nexus, 'miner').ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.paused, false);

    // Saturate Harvesters -> Step 5: INTRO_AND_QUEUE_BUILDER
    nexus.queue = [];
    const minerCap = RTSCore.getTeamMinerCap(w, 'player');
    while (RTSCore.countTeamRole(w, 'player', 'unit', 'miner', true) < minerCap) {
      w.spawnUnit('player', fac, 'miner', nexus.x + 20, nexus.y + 20, w.upgrades.player);
    }
    w.resources.player = 300;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'INTRO_AND_QUEUE_BUILDER');
    assert.equal(g.paused, true);
    assert.deepEqual(Array.from(g.highlightCmds), ['train-builder']);

    // Queue Builder -> unpauses until Builder spawns
    assert.equal(RTSCore.queueUnitTraining(w, nexus, 'builder').ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'INTRO_AND_QUEUE_BUILDER');
    assert.equal(g.paused, false);

    // Builder spawns -> Step 6: BUILD_FIRST_FAB
    nexus.queue = [];
    const builder = w.spawnUnit('player', fac, 'builder', nexus.x + 40, nexus.y + 40, w.upgrades.player);
    w.selectedIds = [];
    w.resources.player = 400;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'BUILD_FIRST_FAB');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.entityId, builder.id);

    // Select builder -> build-military -> pendingBuild -> confirm-build -> start construction -> unpauses
    w.selectedIds = [builder.id];
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.deepEqual(Array.from(g.highlightCmds), ['build-military']);
    w.pendingBuild = { builderId: builder.id, role: 'military', x: nexus.x + 100, y: nexus.y + 90, valid: true, reason: '' };
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.deepEqual(Array.from(g.highlightCmds), ['confirm-build']);
    w.pendingBuild = null;
    const fab1Res = RTSCore.startBuildingConstruction(w, builder, 'military', nexus.x + 100, nexus.y + 90);
    assert.equal(fab1Res.ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'BUILD_FIRST_FAB');
    assert.equal(g.paused, false);

    // 1st War Fab / Marrow Pit completes -> Step 7: QUEUE_FIRST_FOUR_UNITS
    fab1Res.site.built = true;
    w.selectedIds = [];
    w.resources.player = 600;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'QUEUE_FIRST_FOUR_UNITS');
    assert.equal(g.paused, true);
    w.selectedIds = [fab1Res.site.id];
    for (let k = 0; k < 4; k++) {
      assert.equal(RTSCore.queueUnitTraining(w, fab1Res.site, 'infantry').ok, true);
    }
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.paused, false, 'Step 7 unpauses once 4 combat units queued');

    // 2 combat units spawn -> Step 8: BUILD_SECOND_FAB
    fab1Res.site.queue = [];
    for (let k = 0; k < 2; k++) {
      w.spawnUnit('player', fac, 'infantry', fab1Res.site.x + 30 + k * 20, fab1Res.site.y + 40, w.upgrades.player);
      w.tutorialMetrics.combatProduced++;
    }
    w.selectedIds = [];
    w.resources.player = 400;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'BUILD_SECOND_FAB');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.entityId, builder.id);
    const fab2Slot = RTSCore.findBuildSlotNearNexus(nexus, w.entities, w.nodes, RTSCore.BUILDING_SPECS.military.radius, false);
    const fab2Res = RTSCore.startBuildingConstruction(w, builder, 'military', fab2Slot.x, fab2Slot.y);
    assert.equal(fab2Res.ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.paused, false);

    // 2nd War Fab / Marrow Pit completes -> Step 9: INTRO_FABS_MACRO_AND_UNITS
    fab2Res.site.built = true;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'INTRO_FABS_MACRO_AND_UNITS');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.type, 'selector');
    assert.equal(g.spotlight.selector, '#btn-fabs-hotkey');
    assert.ok(g.tooltip.title.includes(tCfg.macroLabel));

    // Tour every combat unit of the faction (3 for tech, 4 for bio including Scout at Brood Heart)
    assert.equal(RTSCore.advanceEasyAiGuideStep(g, w), true);
    for (let ui = 0; ui < tCfg.unitTour.length; ui++) {
      RTSCore.stepEasyAiGuideState(g, w, 0);
      const item = tCfg.unitTour[ui];
      assert.equal(g.paused, true);
      assert.equal(g.spotlight.type, 'cmd');
      assert.equal(g.spotlight.cmd, item.cmd);
      assert.ok(g.tooltip.title.includes(item.name));
      assert.equal(RTSCore.advanceEasyAiGuideStep(g, w), true);
    }

    // Step 10: PRODUCE_TEN_UNITS (Unpaused + 5s Dual-Fab Watchdog)
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'PRODUCE_TEN_UNITS');
    assert.equal(g.paused, false);
    w.resources.player = 600;
    // Queue only 1 of 2 fabs -> still 1 idle fab -> 4.9s stays unpaused, 5.1s pauses
    assert.equal(RTSCore.queueUnitTraining(w, fab1Res.site, 'infantry').ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 4.9);
    assert.equal(g.paused, false, 'Under 5s partial-idle stays unpaused');
    RTSCore.stepEasyAiGuideState(g, w, 0.2);
    assert.equal(g.paused, true, '5s with one idle Fab/Pit pauses');
    assert.ok(g.tooltip.body.includes(tCfg.fabPlural));

    // Queue 2nd fab as well -> unpauses immediately
    assert.equal(RTSCore.queueUnitTraining(w, fab2Res.site, 'infantry').ok, true);
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.paused, false);

    // Produce 10 units -> Step 11: DOUBLE_TAP_FABS
    fab1Res.site.queue = [];
    fab2Res.site.queue = [];
    for (let k = 0; k < 10; k++) {
      w.spawnUnit('player', fac, 'infantry', fab1Res.site.x + 25 + (k % 5) * 20, fab1Res.site.y + 65 + Math.floor(k / 5) * 20, w.upgrades.player);
      w.tutorialMetrics.combatProduced++;
    }
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'DOUBLE_TAP_FABS');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.selector, '#btn-fabs-hotkey');

    // Double-tap macro button -> Step 12: MINIMAP_FIND_ENEMY
    w.selectedIds = [fab1Res.site.id, fab2Res.site.id];
    w.rallyArmed = true;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'MINIMAP_FIND_ENEMY');
    assert.equal(g.paused, true);
    assert.equal(g.revealEnemyNexus, true);
    assert.equal(g.spotlight.type, 'minimap-corner');

    // Tap enemy minimap corner -> Step 13: RALLY_TO_ENEMY_BASE & pan to enemy
    g.step12MinimapTapped = true;
    const rEnemyPan = RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(rEnemyPan.didPanToEnemy, true);
    assert.equal(g.stepId, 'RALLY_TO_ENEMY_BASE');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.type, 'world-point');

    // Set rally point over enemy base -> Step 14: GHOST_DRAG_SELECT_ARMY
    RTSCore.setBuildingRallyPoint([fab1Res.site, fab2Res.site], enemyNexus.x, enemyNexus.y);
    g.step13RallySet = true;
    const rArmyPan = RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(rArmyPan.didPanToArmy, true);
    assert.equal(g.stepId, 'GHOST_DRAG_SELECT_ARMY');
    assert.equal(g.paused, true);
    assert.equal(g.spotlight.type, 'army-box');

    // Box selection prefers combat units over buildings when preferUnits=true
    const boxPicked = RTSCore.computeBoxSelection(
      w.entities,
      'player',
      { x1: g.spotlight.x1 - 80, y1: g.spotlight.y1 - 80, x2: g.spotlight.x2 + 80, y2: g.spotlight.y2 + 80 },
      { preferUnits: true }
    );
    assert.ok(boxPicked.length >= 10, 'preferUnits selects army rather than blocking on nearby Fab/Pit');
    w.selectedIds = boxPicked;

    // Step 15a/b/c -> Tutorial Complete
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.stepId, 'MINIMAP_AND_ATTACK_MOVE_FINISH');
    assert.equal(g.step15Sub, 'minimap');
    assert.equal(g.spotlight.type, 'minimap-corner');

    g.step15MinimapTapped = true;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.step15Sub, 'arm');
    assert.equal(g.spotlight.cmd, 'cmd-attack-move');

    w.attackMoveArmed = true;
    RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(g.step15Sub, 'target');
    assert.equal(g.spotlight.type, 'world-point');
    assert.equal(g.spotlight.isTargetRing, true);

    g.step15TargetTapped = true;
    const rDone = RTSCore.stepEasyAiGuideState(g, w, 0);
    assert.equal(rDone.didComplete, true);
    assert.equal(g.active, false);
    assert.equal(g.completed, true);
    assert.equal(g.paused, false);
  }

  // 5. Soft-lock prevention: idle watchdogs never pause when broke or supply capped; skip works cleanly
  {
    const wBroke = RTSCore.createInitialWorld('tech', 'easy');
    const nx = wBroke.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
    wBroke.spawnBuilding('player', 'tech', 'military', nx.x + 120, nx.y + 40, true);
    wBroke.spawnBuilding('player', 'tech', 'military', nx.x + 190, nx.y + 40, true);
    const gWatch = RTSCore.createEasyAiGuideState(true);
    gWatch.stepIndex = 10;
    gWatch.stepId = 'PRODUCE_TEN_UNITS';
    gWatch.paused = false;
    gWatch.step10BaselineProduced = 0;
    wBroke.resources.player = 0;
    RTSCore.stepEasyAiGuideState(gWatch, wBroke, 6.0);
    assert.equal(gWatch.paused, false, '5s watchdog never pauses if player cannot afford combat unit');

    // Supply cap also prevents watchdog pause
    wBroke.resources.player = 500;
    while (RTSCore.countTeamTotalUnits(wBroke, 'player', true) < RTSCore.UNIT_SUPPLY_CAP) {
      wBroke.spawnUnit('player', 'tech', 'miner', nx.x + 30, nx.y + 30, wBroke.upgrades.player);
    }
    RTSCore.stepEasyAiGuideState(gWatch, wBroke, 6.0);
    assert.equal(gWatch.paused, false, 'Watchdog never pauses at unit supply cap');

    // Skip Tutorial cleans all state and unpauses
    const gSkip = RTSCore.createEasyAiGuideState(true);
    assert.equal(RTSCore.skipEasyAiGuide(gSkip), true);
    assert.equal(gSkip.active, false);
    assert.equal(gSkip.cancelled, true);
    assert.equal(gSkip.paused, false);
    assert.equal(gSkip.spotlight.type, 'none');
  }

  // 6. Smart tooltip positioning avoids overlapping spotlighted rect & clamps inside mobile viewport
  {
    const vp = { w: 390, h: 844 };
    const card = { w: 310, h: 136 };
    const btnTarget = { x: 110, y: 740, w: 160, h: 64 };
    const posAbove = RTSCore.computeGuideTooltipPosition(btnTarget, vp, card, { top: 86, bottom: 14 });
    assert.ok(posAbove.y + card.h <= btnTarget.y, 'Tooltip places above bottom HUD button without overlap');
    assert.ok(posAbove.x >= 12 && posAbove.x + card.w <= vp.w - 12, 'Tooltip clamps cleanly inside 390px mobile width');

    const centerTarget = { x: 140, y: 360, w: 110, h: 110 };
    const posCenter = RTSCore.computeGuideTooltipPosition(centerTarget, vp, card, { top: 86, bottom: 14 });
    const overlapX = Math.max(0, Math.min(posCenter.x + card.w, centerTarget.x + centerTarget.w) - Math.max(posCenter.x, centerTarget.x));
    const overlapY = Math.max(0, Math.min(posCenter.y + card.h, centerTarget.y + centerTarget.h) - Math.max(posCenter.y, centerTarget.y));
    assert.equal(overlapX * overlapY, 0, 'Tooltip has zero overlap with centered world target');
  }
});

test('55. v0.4.9 Chitin army balance reduces Marrow Pit unit spawn times by 15% and all Chitin army unit costs by 10% rounded without altering other stats', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.4.9');
  assert.equal(RTSCore.APP_VERSION, '0.4.9');
  assert.ok(html.includes('<meta name="app-version" content="0.4.9" />'));

  // Marrow Pit army units: -15% trainTime, updated costs (40, 85, 75)
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.infantry.cost, 40);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.infantry.trainTime, 3.23);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.bruiser.cost, 85);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.bruiser.trainTime, 5.78);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.sniper.cost, 75);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.sniper.trainTime, 5.27);

  // Chitin Scout (trained at Brood Heart, NOT Marrow Pit): -10% cost (rounded), trainTime unchanged
  assert.equal(RTSCore.ABILITY_AND_SINK_CONFIG.chitinScout.cost, 27);
  assert.equal(RTSCore.ABILITY_AND_SINK_CONFIG.chitinScout.buildTime, 2.5);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.scout.cost, 27);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.scout.trainTime, 2.5);

  // Unchanged Chitin non-army units (Scavenger harvester & Weaver builder)
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.miner.cost, 50);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.miner.trainTime, 4.5);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.builder.cost, 75);
  assert.equal(RTSCore.UNIT_BASE_SPECS.bio.builder.trainTime, 5.5);

  // Unchanged Axiom units
  assert.deepEqual(
    {
      miner: [RTSCore.UNIT_BASE_SPECS.tech.miner.cost, RTSCore.UNIT_BASE_SPECS.tech.miner.trainTime],
      builder: [RTSCore.UNIT_BASE_SPECS.tech.builder.cost, RTSCore.UNIT_BASE_SPECS.tech.builder.trainTime],
      infantry: [RTSCore.UNIT_BASE_SPECS.tech.infantry.cost, RTSCore.UNIT_BASE_SPECS.tech.infantry.trainTime],
      bruiser: [RTSCore.UNIT_BASE_SPECS.tech.bruiser.cost, RTSCore.UNIT_BASE_SPECS.tech.bruiser.trainTime],
      sniper: [RTSCore.UNIT_BASE_SPECS.tech.sniper.cost, RTSCore.UNIT_BASE_SPECS.tech.sniper.trainTime]
    },
    {
      miner: [50, 4.5],
      builder: [75, 5.5],
      infantry: [55, 4.5],
      bruiser: [100, 7.0],
      sniper: [90, 6.5]
    }
  );

  // Verify queueUnitTraining deducts the exact updated cost and sets the exact updated trainTime
  const wBio = RTSCore.createInitialWorld('bio', 'medium');
  const nexus = wBio.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const pit = wBio.spawnBuilding('player', 'bio', 'military', nexus.x + 140, nexus.y - 40, true);
  wBio.resources.player = 500;
  assert.equal(RTSCore.queueUnitTraining(wBio, pit, 'infantry').ok, true);
  assert.equal(wBio.resources.player, 500 - 40);
  assert.equal(pit.trainTimer, 3.23);
  assert.equal(RTSCore.queueUnitTraining(wBio, nexus, 'scout').ok, true);
  assert.equal(wBio.resources.player, 500 - 40 - 27);
  assert.equal(nexus.trainTimer, 2.5);
});

test('56. Zero combat knockback and smooth look-ahead tangent pathing around boulders and buildings for both Axiom and Chitin', () => {
  // 1. ZERO KNOCKBACK: Swarming Chitin Skitterers + Juggernaut Dash vs holding Axiom defenders (and Axiom vs Chitin)
  for (const [atkFac, defFac] of [['bio', 'tech'], ['tech', 'bio']] as const) {
    const w = RTSCore.createInitialWorld(atkFac, 'medium');
    // Remove starting miners in-place so w.spawnUnit continues pushing into the same world.entities array
    for (let i = w.entities.length - 1; i >= 0; i--) {
      if (w.entities[i].kind !== 'building') w.entities.splice(i, 1);
    }

    const defFront = w.spawnUnit('enemy', defFac, 'bruiser', 1320, 750, w.upgrades.enemy);
    defFront.order = 'hold';
    const defBack = w.spawnUnit('enemy', defFac, 'infantry', 1355, 750, w.upgrades.enemy);
    defBack.order = 'hold';
    const initDefFrontX = defFront.x;
    const initDefFrontY = defFront.y;
    const initDefBackX = defBack.x;
    const initDefBackY = defBack.y;

    const swarm: any[] = [];
    for (let k = 0; k < 6; k++) {
      const s = w.spawnUnit('player', atkFac, 'infantry', 1220 - (k % 2) * 18, 738 + Math.floor(k / 2) * 12, w.upgrades.player);
      s.order = 'attack';
      s.targetId = defFront.id;
      swarm.push(s);
    }

    const prevPos = swarm.map(u => ({
      x: u.x,
      y: u.y,
      ang: Math.atan2(defFront.y - u.y, defFront.x - u.x),
      dist: Math.hypot(defFront.x - u.x, defFront.y - u.y)
    }));
    let totalDamageDealt = 0;
    const initEnemyHp = defFront.hp + defFront.shield + defBack.hp + defBack.shield;
    for (let step = 0; step < 30; step++) {
      RTSCore.stepSimulation(w, 0.05);
      // Holding defenders must never get pushed backward or out of position
      if (!defFront.dead) assert.ok(Math.hypot(defFront.x - initDefFrontX, defFront.y - initDefFrontY) < 0.05, `${defFac} front defender not pushed back`);
      if (!defBack.dead) assert.ok(Math.hypot(defBack.x - initDefBackX, defBack.y - initDefBackY) < 0.05, `${defFac} back defender not pushed back`);
      // Swarming attackers must never be knocked backward along their forward engagement direction
      for (let k = 0; k < swarm.length; k++) {
        const u = swarm[k];
        if (!u.dead) {
          const dx = u.x - prevPos[k].x;
          const dy = u.y - prevPos[k].y;
          const fwdDot = dx * Math.cos(prevPos[k].ang) + dy * Math.sin(prevPos[k].ang);
          const curDist = Math.hypot(defFront.x - u.x, defFront.y - u.y);
          assert.ok(fwdDot >= -0.25, `${atkFac} swarmer ${k} never knocked backward along engagement dir (fwdDot=${fwdDot.toFixed(3)})`);
          assert.ok(curDist <= prevPos[k].dist + 0.65, `${atkFac} swarmer ${k} never pushed away from target (${prevPos[k].dist.toFixed(2)} -> ${curDist.toFixed(2)})`);
          prevPos[k] = { x: u.x, y: u.y, ang: u.angle, dist: curDist };
        }
      }
      // Units keep soft separation and never stack on exact same pixel
      const alive = w.entities.filter((e: any) => !e.dead && e.kind === 'unit');
      for (let i = 0; i < alive.length; i++) {
        for (let j = i + 1; j < alive.length; j++) {
          const d = Math.hypot(alive[i].x - alive[j].x, alive[i].y - alive[j].y);
          assert.ok(d > 2.0, `Units stay separated instead of stacking (${d.toFixed(2)}px)`);
        }
      }
    }
    const remEnemyHp = (defFront.dead ? 0 : defFront.hp + defFront.shield) + (defBack.dead ? 0 : defBack.hp + defBack.shield);
    totalDamageDealt = initEnemyHp - remEnemyHp;
    assert.ok(totalDamageDealt > 0, `${atkFac} swarm actively dealt damage during simulation`);
  }

  // 1b. Juggernaut Predator Dash deals damage with zero knockback impulse
  {
    const wDash = RTSCore.createInitialWorld('bio', 'medium');
    for (let i = wDash.entities.length - 1; i >= 0; i--) {
      if (wDash.entities[i].kind !== 'building') wDash.entities.splice(i, 1);
    }
    RTSCore.applyUpgradeToTeam(wDash, 'player', 'bruiser');
    const jugg = wDash.spawnUnit('player', 'bio', 'bruiser', 900, 750, wDash.upgrades.player);
    const target = wDash.spawnUnit('enemy', 'tech', 'bruiser', 1020, 750, wDash.upgrades.enemy);
    target.order = 'hold';
    const startTargetX = target.x;
    assert.equal(RTSCore.triggerBioBruiserDash(wDash, [jugg], target.x, target.y), 1);
    for (let s = 0; s < 10; s++) RTSCore.stepSimulation(wDash, 0.04);
    assert.ok(target.shield < target.maxShield || target.hp < target.maxHp, 'Dash still hits target');
    assert.ok(target.x >= startTargetX - 0.05 && Math.abs(target.x - startTargetX) < 12, 'Dash impact causes zero knockback');
  }

  // 2. SMOOTH PATHING AROUND BOULDERS & BUILDINGS (both Axiom and Chitin)
  const centerRock = RTSCore.OBSTACLES[0];
  for (const fac of ['tech', 'bio'] as const) {
    const wObs = RTSCore.createInitialWorld(fac, 'medium');
    // Unit starts West, slightly North of centerRock -> shorter route is North around rock to East side
    const startX = centerRock.x - centerRock.r - 95;
    const startY = centerRock.y - 14;
    const goalX = centerRock.x + centerRock.r + 95;
    const goalY = centerRock.y;
    const runner = wObs.spawnUnit('player', fac, 'infantry', startX, startY, wObs.upgrades.player);
    runner.order = 'move';
    runner.targetX = goalX;
    runner.targetY = goalY;

    let minYSeen = runner.y;
    let stuckFrames = 0;
    for (let step = 0; step < 160; step++) {
      const px = runner.x;
      const py = runner.y;
      RTSCore.stepSimulation(wObs, 0.05);
      minYSeen = Math.min(minYSeen, runner.y);
      // Never penetrates boulder
      const dRock = Math.hypot(runner.x - centerRock.x, runner.y - centerRock.y);
      assert.ok(dRock >= centerRock.r + runner.radius - 0.25, `${fac} clears boulder (${dRock.toFixed(1)})`);
      if (runner.order === 'move' && Math.hypot(runner.x - px, runner.y - py) < 0.2) stuckFrames++;
      if (runner.order === 'idle') break;
    }
    assert.equal(stuckFrames, 0, `${fac} never stalls while steering around boulder`);
    assert.ok(minYSeen < centerRock.y - centerRock.r * 0.6, `${fac} took shorter North side around center boulder`);
    assert.ok(Math.hypot(runner.x - goalX, runner.y - goalY) <= 12, `${fac} arrived at far-side waypoint across boulder`);

    // Clicking inside boulder sends unit smoothly to rim and settles to idle
    const rimWalker = wObs.spawnUnit('player', fac, 'infantry', centerRock.x - centerRock.r - 70, centerRock.y, wObs.upgrades.player);
    rimWalker.order = 'move';
    rimWalker.targetX = centerRock.x;
    rimWalker.targetY = centerRock.y;
    for (let step = 0; step < 80; step++) RTSCore.stepSimulation(wObs, 0.05);
    assert.equal(rimWalker.order, 'idle', `${fac} settles cleanly at boulder rim when target clicked inside rock`);
    assert.ok(Math.hypot(rimWalker.x - centerRock.x, rimWalker.y - centerRock.y) >= centerRock.r + rimWalker.radius - 0.25);

    // Pathing directly across starting Nexus (entities[0], index < unit) AND a newly built structure
    const pNexus = wObs.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
    const farBld = wObs.spawnBuilding('player', fac, 'military', pNexus.x + 280, pNexus.y - 120, true);
    const bRunner = wObs.spawnUnit('player', fac, 'infantry', pNexus.x - pNexus.radius - 75, pNexus.y + 10, wObs.upgrades.player);
    bRunner.order = 'move';
    bRunner.targetX = pNexus.x + pNexus.radius + 85;
    bRunner.targetY = pNexus.y;
    for (let step = 0; step < 120; step++) {
      RTSCore.stepSimulation(wObs, 0.05);
      const dNex = Math.hypot(bRunner.x - pNexus.x, bRunner.y - pNexus.y);
      const dFab = Math.hypot(bRunner.x - farBld.x, bRunner.y - farBld.y);
      assert.ok(dNex >= pNexus.radius + bRunner.radius - 0.25, `${fac} unit never clips starting Nexus (${dNex.toFixed(1)})`);
      assert.ok(dFab >= farBld.radius + bRunner.radius - 0.25, `${fac} unit never clips nearby building`);
      if (bRunner.order === 'idle') break;
    }
    assert.ok(Math.hypot(bRunner.x - (pNexus.x + pNexus.radius + 85), bRunner.y - pNexus.y) <= 12, `${fac} steered cleanly around starting Nexus`);
  }
});

test('57. Data-driven MAPS registry implements Sector 7 Conduit, Relay Cross, and The Fringe with varied mineral patches and capsule/circle obstacles', () => {
  assert.equal(RTSCore.DEFAULT_MAP_ID, 'sector_7_conduit');
  const mapList = RTSCore.getMapList();
  assert.equal(mapList.length, 10);
  assert.deepEqual(Array.from(mapList.map((m: any) => m.id)), [
    'sector_7_conduit',
    'relay_cross',
    'the_fringe',
    'shattered_spire',
    'vanguard_bastion',
    'marrow_trench',
    'radian_proving_grounds',
    'hive_carapace_crossing',
    'vitae_basin',
    'the_rift_core'
  ]);
  assert.equal(RTSCore.getMapConfig('unknown_map').id, 'sector_7_conduit');

  // Verify required metadata, edge clearances, varied mineral amounts, and obstacle data on all 10 maps
  for (const m of mapList) {
    assert.ok(typeof m.id === 'string' && m.name && m.description, `Map ${m.id} has id/name/description`);
    assert.ok(Array.isArray(m.mineralPatches) && m.mineralPatches.length >= 4);
    assert.ok(Array.isArray(m.obstacles) && m.obstacles.length >= 2);
    for (const p of m.mineralPatches) {
      assert.equal(typeof p.x, 'number');
      assert.equal(typeof p.y, 'number');
      assert.ok(typeof p.amount === 'number' && p.amount >= 450);
    }

    const w = RTSCore.createInitialWorld('tech', 'medium', { mapId: m.id });
    assert.equal(w.mapId, m.id);
    assert.equal(w.mapName, m.name);
    assert.equal(w.resources.player, 150);
    assert.equal(w.resources.enemy, 150);
    assert.equal(RTSCore.countTeamRole(w, 'player', 'building', 'nexus', false), 1);
    assert.equal(RTSCore.countTeamRole(w, 'enemy', 'building', 'nexus', false), 1);
    assert.equal(RTSCore.countTeamRole(w, 'player', 'unit', 'miner', false), 2);
    assert.equal(RTSCore.countTeamRole(w, 'enemy', 'unit', 'miner', false), 2);

    // Every mineral node across all 3 maps respects >= 270px GUI edge clearance
    for (const node of w.nodes) {
      assert.ok(node.x - node.radius >= 270, `${m.id} node ${node.id} left margin >= 270`);
      assert.ok(RTSCore.MAP_W - (node.x + node.radius) >= 270, `${m.id} node ${node.id} right margin >= 270`);
      assert.ok(node.y - node.radius >= 270, `${m.id} node ${node.id} top margin >= 270`);
      assert.ok(RTSCore.MAP_H - (node.y + node.radius) >= 270, `${m.id} node ${node.id} bottom margin >= 270`);
    }

    // Starting miners successfully mine and deposit resources on every map
    for (let s = 0; s < 140; s++) RTSCore.stepSimulation(w, 0.05);
    assert.ok(w.totalMined.player > 0 && w.totalMined.enemy > 0, `${m.id} miners actively harvest and deposit`);
  }

  // 1. Default map matches Sector 7 Conduit (4 patches, 5 center boulders, existing X/corner layout)
  const wDefault = RTSCore.createInitialWorld('tech', 'medium');
  assert.equal(wDefault.mapId, 'sector_7_conduit');
  assert.equal(wDefault.nodes.length, 16);
  assert.equal(wDefault.obstacles.length, 5);
  assert.ok(wDefault.obstacles.every((o: any) => o.type === 'boulder' && o.shape === 'circle'));
  assert.equal(wDefault.playerSpawn.x, RTSCore.BASE_INSET_X);
  assert.equal(wDefault.playerSpawn.y, RTSCore.MAP_H - RTSCore.BASE_INSET_Y);

  // 2. Relay Cross: 4-patch + cross (top, bottom, left, right) + 4 light center cover pillars
  const rc = RTSCore.getMapConfig('relay_cross');
  assert.equal(rc.name, 'Relay Cross');
  assert.equal(rc.mineralPatches.length, 4);
  assert.equal(rc.obstacles.length, 4);
  assert.ok(rc.obstacles.every((o: any) => o.type === 'pillar' && o.shape === 'circle'));
  const wRc = RTSCore.createInitialWorld('bio', 'medium', { mapId: 'relay_cross' });
  assert.equal(wRc.nodes.length, 16);
  assert.equal(wRc.expansionSites.length, 2);
  // Top-center enemy & bottom-center player
  assert.equal(wRc.playerSpawn.x, Math.round(RTSCore.MAP_W * 0.5));
  assert.equal(wRc.enemySpawn.x, Math.round(RTSCore.MAP_W * 0.5));
  assert.ok(wRc.playerSpawn.y > RTSCore.MAP_H * 0.7 && wRc.enemySpawn.y < RTSCore.MAP_H * 0.3);
  // Left & right neutral expansions aligned at mid-Y
  assert.ok(wRc.expansionSites.some((s: any) => s.x < 700 && Math.abs(s.y - RTSCore.MAP_H * 0.5) < 5));
  assert.ok(wRc.expansionSites.some((s: any) => s.x > RTSCore.MAP_W - 700 && Math.abs(s.y - RTSCore.MAP_H * 0.5) < 5));

  // 3. The Fringe: 6-patch mirrored left/right flanks with varied amounts (600/700/800), open center, 4 capsule flank ridges/walls
  const tf = RTSCore.getMapConfig('the_fringe');
  assert.equal(tf.name, 'The Fringe');
  assert.equal(tf.mineralPatches.length, 6);
  const leftPatches = tf.mineralPatches.filter((p: any) => p.x < RTSCore.MAP_W * 0.5);
  const rightPatches = tf.mineralPatches.filter((p: any) => p.x > RTSCore.MAP_W * 0.5);
  assert.equal(leftPatches.length, 3);
  assert.equal(rightPatches.length, 3);
  assert.deepEqual(
    Array.from(tf.mineralPatches.map((p: any) => p.amount).sort((a: number, b: number) => a - b)),
    [600, 600, 700, 700, 800, 800]
  );
  // Open contested center (zero obstacles within 320px of map center)
  for (const ob of tf.obstacles) {
    const cp = RTSCore.getClosestObstaclePoint(ob, RTSCore.MAP_W * 0.5, RTSCore.MAP_H * 0.5);
    assert.ok(Math.hypot(cp.x - RTSCore.MAP_W * 0.5, cp.y - RTSCore.MAP_H * 0.5) > 320, `The Fringe center stays open (${ob.id})`);
  }
  assert.ok(tf.obstacles.some((o: any) => o.type === 'ridge' && o.shape === 'capsule'));
  assert.ok(tf.obstacles.some((o: any) => o.type === 'wall' && o.shape === 'capsule'));

  const wTf = RTSCore.createInitialWorld('tech', 'medium', { mapId: 'the_fringe' });
  assert.equal(wTf.nodes.length, 24);
  assert.equal(wTf.expansionSites.length, 4);
  const highYield = wTf.nodes.filter((n: any) => n.maxAmount === 800);
  const midYield = wTf.nodes.filter((n: any) => n.maxAmount === 700);
  assert.equal(highYield.length, 8);
  assert.equal(midYield.length, 8);

  // Build validation blocks buildings overlapping Relay Cross pillars AND The Fringe capsule walls
  const rcPillar = wRc.obstacles[0];
  assert.equal(RTSCore.validateBuildPlacement(wRc, rcPillar.x, rcPillar.y, RTSCore.BUILDING_SPECS.military.radius).ok, false);
  const tfCap = wTf.obstacles[0];
  assert.equal(RTSCore.validateBuildPlacement(wTf, (tfCap.x1 + tfCap.x2) * 0.5, (tfCap.y1 + tfCap.y2) * 0.5, RTSCore.BUILDING_SPECS.military.radius).ok, false);

  // AI findBestExpansionSite picks valid expansion from active map's expansionSites
  const rcExp = RTSCore.findBestExpansionSite(wRc, wRc.enemySpawn.x, wRc.enemySpawn.y);
  const tfExp = RTSCore.findBestExpansionSite(wTf, wTf.enemySpawn.x, wTf.enemySpawn.y);
  assert.ok(rcExp && wRc.expansionSites.some((s: any) => s.id === rcExp.id));
  assert.ok(tfExp && wTf.expansionSites.some((s: any) => s.id === tfExp.id));

  // Smooth unit steering & collision around The Fringe capsule wall AND Relay Cross pillar
  for (const [mapId, ob] of [['relay_cross', rcPillar], ['the_fringe', tfCap]] as const) {
    for (const fac of ['tech', 'bio'] as const) {
      const wNav = RTSCore.createInitialWorld(fac, 'medium', { mapId });
      const midX = ob.shape === 'capsule' ? (ob.x1 + ob.x2) * 0.5 : ob.x;
      const midY = ob.shape === 'capsule' ? (ob.y1 + ob.y2) * 0.5 : ob.y;
      const runner = wNav.spawnUnit('player', fac, 'infantry', midX - 140, midY - 10, wNav.upgrades.player);
      const goalX = midX + 140;
      const goalY = midY;
      runner.order = 'move';
      runner.targetX = goalX;
      runner.targetY = goalY;

      let stuck = 0;
      for (let step = 0; step < 200; step++) {
        const px = runner.x;
        const py = runner.y;
        RTSCore.stepSimulation(wNav, 0.05);
        const cp = RTSCore.getClosestObstaclePoint(ob, runner.x, runner.y);
        const dObs = Math.hypot(runner.x - cp.x, runner.y - cp.y);
        assert.ok(dObs >= cp.r + runner.radius - 0.25, `${mapId} ${fac} clears obstacle (${dObs.toFixed(1)})`);
        if (runner.order === 'move' && Math.hypot(runner.x - px, runner.y - py) < 0.2) stuck++;
        if (runner.order === 'idle') break;
      }
      assert.equal(stuck, 0, `${mapId} ${fac} never stalls steering around ${ob.type}`);
      assert.ok(Math.hypot(runner.x - goalX, runner.y - goalY) <= 14, `${mapId} ${fac} reached far side of ${ob.type}`);
    }
  }
});

test('58. Maps 4-6 (Shattered Spire, Vanguard Bastion, Marrow Trench) add distinct tactical ridges, L-bastions, center pillars, and multi-lane barriers', () => {
  // Map 4: Shattered Spire (Duplicate of 4-Patch X)
  const s7 = RTSCore.getMapConfig('sector_7_conduit');
  const ss = RTSCore.getMapConfig('shattered_spire');
  assert.equal(ss.name, 'Shattered Spire');
  assert.equal(ss.mineralPatches.length, 4);
  assert.deepEqual({ ...ss.playerSpawn }, { ...s7.playerSpawn });
  assert.deepEqual({ ...ss.enemySpawn }, { ...s7.enemySpawn });
  const ssOuter = ss.mineralPatches.filter((p: any) => p.ownerTeam === 'neutral');
  const s7Outer = s7.mineralPatches.filter((p: any) => p.ownerTeam === 'neutral');
  assert.ok(ssOuter.every((p: any, idx: number) => p.amount > s7Outer[idx].amount), 'Shattered Spire rewards outer expansion past the choke');
  assert.equal(ss.obstacles.length, 2);
  assert.ok(ss.obstacles.every((o: any) => o.type === 'ridge' && o.shape === 'capsule'));
  // Tight central choke gap between inner ridge tips (~160-210px clear surface gap) and wide side flank lanes
  const rNw = ss.obstacles[0];
  const rSe = ss.obstacles[1];
  const chokeSurfaceGap = Math.hypot(rSe.x2 - rNw.x2, rSe.y2 - rNw.y2) - (rNw.r + rSe.r);
  assert.ok(chokeSurfaceGap >= 150 && chokeSurfaceGap <= 210, `Central choke surface gap is tight (${chokeSurfaceGap.toFixed(1)}px)`);
  assert.ok(rNw.y1 > 500 && rSe.y1 < RTSCore.MAP_H - 500, 'Wide flank lanes open around outer ridge tips');

  // Unit marches cleanly through Shattered Spire central choke
  const wSs = RTSCore.createInitialWorld('tech', 'medium', { mapId: 'shattered_spire' });
  const ssRunner = wSs.spawnUnit('player', 'tech', 'infantry', 1320, 1240, wSs.upgrades.player);
  ssRunner.order = 'move';
  ssRunner.targetX = 1640;
  ssRunner.targetY = 1020;
  for (let i = 0; i < 160; i++) {
    RTSCore.stepSimulation(wSs, 0.05);
    if (ssRunner.order === 'idle') break;
  }
  assert.ok(Math.hypot(ssRunner.x - 1640, ssRunner.y - 1020) <= 14, 'Units traverse Shattered Spire central choke cleanly');

  // Map 5: Vanguard Bastion (Duplicate of 4-Patch Cross)
  const rc = RTSCore.getMapConfig('relay_cross');
  const vb = RTSCore.getMapConfig('vanguard_bastion');
  assert.equal(vb.name, 'Vanguard Bastion');
  assert.equal(vb.mineralPatches.length, 4);
  assert.deepEqual({ ...vb.playerSpawn }, { ...rc.playerSpawn });
  assert.deepEqual({ ...vb.enemySpawn }, { ...rc.enemySpawn });
  const vbWalls = vb.obstacles.filter((o: any) => o.type === 'wall' && o.shape === 'capsule');
  const vbPillars = vb.obstacles.filter((o: any) => o.type === 'pillar' && o.shape === 'circle');
  assert.equal(vbWalls.length, 4, 'Two L-shaped bastion walls (2 capsule legs each)');
  assert.equal(vbPillars.length, 3, 'Cluster of 3 tight center pillars');
  // South & North L-walls share a corner each
  const sH = vbWalls.find((o: any) => o.id === 'vb_south_l_h');
  const sV = vbWalls.find((o: any) => o.id === 'vb_south_l_v');
  const nH = vbWalls.find((o: any) => o.id === 'vb_north_l_h');
  const nV = vbWalls.find((o: any) => o.id === 'vb_north_l_v');
  assert.equal(sH.x1, sV.x1);
  assert.equal(sH.y1, sV.y1);
  assert.equal(nH.x1, nV.x1);
  assert.equal(nH.y1, nV.y1);
  // 3 tight center pillars clustered near map center
  for (const p of vbPillars) {
    assert.ok(Math.hypot(p.x - RTSCore.MAP_W * 0.5, p.y - RTSCore.MAP_H * 0.5) < 130, `Center pillar ${p.id} sits dead center`);
  }
  // Build slot finder works cleanly inside both shielded cross bases
  const wVb = RTSCore.createInitialWorld('bio', 'medium', { mapId: 'vanguard_bastion' });
  const vbPNexus = wVb.entities.find((e: any) => e.team === 'player' && e.role === 'nexus');
  const vbENexus = wVb.entities.find((e: any) => e.team === 'enemy' && e.role === 'nexus');
  const pSlot = RTSCore.findBuildSlotNearNexus(vbPNexus, wVb.entities, wVb.nodes, RTSCore.BUILDING_SPECS.military.radius, false, wVb.obstacles);
  const eSlot = RTSCore.findBuildSlotNearNexus(vbENexus, wVb.entities, wVb.nodes, RTSCore.BUILDING_SPECS.military.radius, false, wVb.obstacles);
  assert.equal(RTSCore.validateBuildPlacement(wVb, pSlot.x, pSlot.y, RTSCore.BUILDING_SPECS.military.radius).ok, true);
  assert.equal(RTSCore.validateBuildPlacement(wVb, eSlot.x, eSlot.y, RTSCore.BUILDING_SPECS.military.radius).ok, true);

  // Map 6: Marrow Trench (Duplicate of 6-Patch Flanks)
  const mt = RTSCore.getMapConfig('marrow_trench');
  assert.equal(mt.name, 'Marrow Trench');
  assert.equal(mt.mineralPatches.length, 6);
  assert.equal(mt.obstacles.length, 4);
  // 4 horizontal barriers separating top/mid and mid/bottom lanes on both left and right
  for (const bar of mt.obstacles) {
    assert.equal(bar.shape, 'capsule');
    assert.equal(bar.y1, bar.y2, `Marrow Trench barrier ${bar.id} is horizontal`);
  }
  const mtMid = mt.mineralPatches.filter((p: any) => Math.abs(p.y - RTSCore.MAP_H * 0.5) < 10);
  const mtCorners = mt.mineralPatches.filter((p: any) => Math.abs(p.y - RTSCore.MAP_H * 0.5) >= 300);
  assert.equal(mtMid.length, 2);
  assert.equal(mtCorners.length, 4);
  const maxMidAmt = Math.max(...mtMid.map((p: any) => p.amount));
  const minCornerAmt = Math.min(...mtCorners.map((p: any) => p.amount));
  assert.ok(maxMidAmt < minCornerAmt, `Mid patches (${maxMidAmt}) are lower than corner patches (${minCornerAmt}) to force multi-lane movement`);

  const wMt = RTSCore.createInitialWorld('bio', 'medium', { mapId: 'marrow_trench' });
  assert.equal(wMt.nodes.length, 24);
  assert.equal(wMt.expansionSites.length, 4);
});

test('59. Maps 7-10 (Radian Proving Grounds, Hive-Carapace Crossing, Vitae Basin, The Rift Core) add open/diagonal-cluster, staggered chicane, split-basin, and 7-patch ring-core layouts', () => {
  const s7 = RTSCore.getMapConfig('sector_7_conduit');
  const rc = RTSCore.getMapConfig('relay_cross');
  const tf = RTSCore.getMapConfig('the_fringe');

  // Map 7: Radian Proving Grounds (2nd Duplicate of 4-Patch X)
  const rpg = RTSCore.getMapConfig('radian_proving_grounds');
  assert.equal(rpg.name, 'Radian Proving Grounds');
  assert.equal(rpg.mineralPatches.length, 4);
  assert.deepEqual({ ...rpg.playerSpawn }, { ...s7.playerSpawn });
  assert.deepEqual({ ...rpg.enemySpawn }, { ...s7.enemySpawn });
  assert.equal(rpg.obstacles.length, 12, '4 diagonal clusters x 3 boulders = 12 boulders');
  assert.ok(rpg.obstacles.every((o: any) => o.type === 'boulder' && o.shape === 'circle'));
  // Open direct center path (> 500px completely clear around map center)
  for (const b of rpg.obstacles) {
    const distFromCenter = Math.hypot(b.x - RTSCore.MAP_W * 0.5, b.y - RTSCore.MAP_H * 0.5) - b.r;
    assert.ok(distFromCenter > 500, `Radian Proving Grounds leaves center wide open (${b.id}: ${distFromCenter.toFixed(1)}px)`);
  }
  // Each corner mineral patch has a nearby 3-boulder cluster guarding its diagonal approach
  for (const p of rpg.mineralPatches) {
    const nearBoulders = rpg.obstacles.filter((b: any) => Math.hypot(b.x - p.x, b.y - p.y) < 520);
    assert.equal(nearBoulders.length, 3, `Patch ${p.id} is guarded by 3 diagonal cover boulders`);
  }
  // Unit traverses open center and navigates SW boulder cluster gaps cleanly
  const wRpg = RTSCore.createInitialWorld('tech', 'medium', { mapId: 'radian_proving_grounds' });
  const rpgRunner = wRpg.spawnUnit('player', 'tech', 'infantry', 620, 1740, wRpg.upgrades.player);
  rpgRunner.order = 'move';
  rpgRunner.targetX = 1480;
  rpgRunner.targetY = 1130;
  for (let i = 0; i < 400; i++) {
    RTSCore.stepSimulation(wRpg, 0.05);
    for (const ob of wRpg.obstacles) {
      const cp = RTSCore.getClosestObstaclePoint(ob, rpgRunner.x, rpgRunner.y);
      assert.ok(Math.hypot(rpgRunner.x - cp.x, rpgRunner.y - cp.y) >= cp.r + rpgRunner.radius - 0.25);
    }
    if (rpgRunner.order === 'idle') break;
  }
  assert.ok(Math.hypot(rpgRunner.x - 1480, rpgRunner.y - 1130) <= 14, 'Units cross Radian Proving Grounds cluster into open center');

  // Map 8: Hive-Carapace Crossing (2nd Duplicate of 4-Patch Cross)
  const hcc = RTSCore.getMapConfig('hive_carapace_crossing');
  assert.equal(hcc.name, 'Hive-Carapace Crossing');
  assert.equal(hcc.mineralPatches.length, 4);
  assert.deepEqual({ ...hcc.playerSpawn }, { ...rc.playerSpawn });
  assert.deepEqual({ ...hcc.enemySpawn }, { ...rc.enemySpawn });
  assert.equal(hcc.obstacles.length, 4, '4 staggered diagonal central rock walls');
  assert.ok(hcc.obstacles.every((o: any) => o.type === 'wall' && o.shape === 'capsule'));
  const hccRich = hcc.mineralPatches.filter((p: any) => p.ownerTeam === 'neutral');
  const hccStd = hcc.mineralPatches.filter((p: any) => p.ownerTeam !== 'neutral');
  assert.equal(hccRich.length, 2);
  assert.equal(hccStd.length, 2);
  assert.ok(Math.min(...hccRich.map((p: any) => p.amount)) > Math.max(...hccStd.map((p: any) => p.amount)), 'Left/Right cross patches are richer than Top/Bottom');

  const wHcc = RTSCore.createInitialWorld('bio', 'medium', { mapId: 'hive_carapace_crossing' });
  const hccRunner = wHcc.spawnUnit('player', 'bio', 'infantry', 1480, 1480, wHcc.upgrades.player);
  hccRunner.order = 'move';
  hccRunner.targetX = 1480;
  hccRunner.targetY = 670;
  for (let i = 0; i < 240; i++) {
    RTSCore.stepSimulation(wHcc, 0.05);
    for (const ob of wHcc.obstacles) {
      const cp = RTSCore.getClosestObstaclePoint(ob, hccRunner.x, hccRunner.y);
      assert.ok(Math.hypot(hccRunner.x - cp.x, hccRunner.y - cp.y) >= cp.r + hccRunner.radius - 0.25);
    }
    if (hccRunner.order === 'idle') break;
  }
  assert.ok(Math.hypot(hccRunner.x - 1480, hccRunner.y - 670) <= 14, 'Units snake cleanly around staggered diagonal walls');

  // Map 9: Vitae Basin (2nd Duplicate of 6-Patch Flanks)
  const vb = RTSCore.getMapConfig('vitae_basin');
  assert.equal(vb.name, 'Vitae Basin');
  assert.equal(vb.mineralPatches.length, 6);
  assert.deepEqual({ ...vb.playerSpawn }, { ...tf.playerSpawn });
  assert.deepEqual({ ...vb.enemySpawn }, { ...tf.enemySpawn });
  const vbRidge = vb.obstacles.find((o: any) => o.id === 'vb_center_ridge');
  const vbBoulders = vb.obstacles.filter((o: any) => o.type === 'boulder' && o.shape === 'circle');
  assert.ok(vbRidge && vbRidge.type === 'ridge' && vbRidge.shape === 'capsule' && vbRidge.r >= 100, 'Large central rock formation splits upper/lower highways');
  assert.equal(vbBoulders.length, 6, 'Small cover boulder near each of the 6 flank patches');
  for (const p of vb.mineralPatches) {
    assert.ok(vbBoulders.some((b: any) => Math.hypot(b.x - p.x, b.y - p.y) < 420), `Cover boulder placed near ${p.id}`);
  }
  const wVb2 = RTSCore.createInitialWorld('tech', 'medium', { mapId: 'vitae_basin' });
  assert.equal(wVb2.nodes.length, 24);
  assert.equal(wVb2.expansionSites.length, 4);
  // Both upper highway (y=920) and lower highway (y=1340) stay passable past center ridge
  const upRunner = wVb2.spawnUnit('player', 'tech', 'infantry', 1050, 920, wVb2.upgrades.player);
  upRunner.order = 'move';
  upRunner.targetX = 1910;
  upRunner.targetY = 920;
  for (let i = 0; i < 360; i++) {
    RTSCore.stepSimulation(wVb2, 0.05);
    if (upRunner.order === 'idle') break;
  }
  assert.ok(Math.hypot(upRunner.x - 1910, upRunner.y - 920) <= 14, 'Upper highway traverses cleanly around central ridge');

  // Map 10: The Rift Core (7-Patch Center Map)
  const trc = RTSCore.getMapConfig('the_rift_core');
  assert.equal(trc.name, 'The Rift Core');
  assert.equal(trc.mineralPatches.length, 7);
  const centerPatch = trc.mineralPatches.find((p: any) => p.id === 'trc_center_core');
  assert.ok(centerPatch, '7th mineral patch exists at center');
  assert.equal(centerPatch.x, Math.round(RTSCore.MAP_W * 0.5));
  assert.equal(centerPatch.y, Math.round(RTSCore.MAP_H * 0.5));
  assert.equal(centerPatch.ownerTeam, 'neutral');
  const flankMax = Math.max(...trc.mineralPatches.filter((p: any) => p.id !== 'trc_center_core').map((p: any) => p.amount));
  assert.ok(centerPatch.amount > flankMax, `Center patch (${centerPatch.amount}) is higher value than all 6 flank patches (${flankMax})`);
  assert.equal(trc.obstacles.length, 4, '4-segment stone ring surrounding center patch leaving 4 narrow cardinal chokes');
  assert.ok(trc.obstacles.every((o: any) => o.type === 'wall' && o.shape === 'capsule'));

  const wTrc = RTSCore.createInitialWorld('tech', 'medium', { mapId: 'the_rift_core' });
  assert.equal(wTrc.nodes.length, 28);
  assert.equal(wTrc.expansionSites.length, 5);
  // Expansion Nexus fits cleanly right next to central core patch without clipping ring walls
  assert.equal(RTSCore.validateBuildPlacement(wTrc, centerPatch.x, centerPatch.y, RTSCore.BUILDING_SPECS.nexus.radius).ok, true);
  // Unit enters center ring cleanly through west choke entrance
  const trcRunner = wTrc.spawnUnit('player', 'tech', 'infantry', 1020, centerPatch.y, wTrc.upgrades.player);
  trcRunner.order = 'move';
  trcRunner.targetX = centerPatch.x;
  trcRunner.targetY = centerPatch.y;
  for (let i = 0; i < 240; i++) {
    RTSCore.stepSimulation(wTrc, 0.05);
    for (const ob of wTrc.obstacles) {
      const cp = RTSCore.getClosestObstaclePoint(ob, trcRunner.x, trcRunner.y);
      assert.ok(Math.hypot(trcRunner.x - cp.x, trcRunner.y - cp.y) >= cp.r + trcRunner.radius - 0.25);
    }
    if (trcRunner.order === 'idle') break;
  }
  assert.ok(Math.hypot(trcRunner.x - centerPatch.x, trcRunner.y - centerPatch.y) <= 14, 'Units enter The Rift Core ring cleanly through cardinal choke');
});

test('60. Pregame Map Selectors (Play vs. AI & 1v1 P2P Lobby), 2D minimap preview wiring, and Host-to-Guest mapId sync work end-to-end', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

  // 1. All 10 maps provide patch counts (4, 6, or 7) and brief 1-line layout tags
  const mapList = RTSCore.getMapList();
  assert.equal(mapList.length, 10);
  const patchCounts = new Set<number>();
  for (const m of mapList) {
    const cnt = RTSCore.getMapPatchCount(m);
    const tag = RTSCore.getMapLayoutTag(m);
    assert.ok(cnt === 4 || cnt === 6 || cnt === 7, `Map ${m.id} patch count (${cnt}) is 4, 6, or 7`);
    patchCounts.add(cnt);
    assert.ok(typeof tag === 'string' && tag.length >= 6 && !tag.includes('\n'), `Map ${m.id} has clean 1-line layoutTag (${tag})`);
  }
  assert.ok(patchCounts.has(4) && patchCounts.has(6) && patchCounts.has(7), 'Registry covers 4, 6, and 7 mineral patch layouts');

  // 2. Pregame screens (Boot Camp / Play vs. AI and 1v1 P2P Lobby) include compact tap-to-open map dropdown + live 2D preview canvas
  const soloSetup = html.slice(html.indexOf('id="screen-bootcamp"'), html.indexOf('id="screen-locker"'));
  assert.ok(soloSetup.includes('id="bootcamp-map-trigger"'), 'Play vs. AI includes collapsible map trigger button');
  assert.ok(soloSetup.includes('id="bootcamp-map-dropdown"'), 'Play vs. AI includes dropdown overlay panel');
  assert.ok(soloSetup.includes('id="bootcamp-map-canvas"'), 'Play vs. AI includes 2D minimap preview canvas');
  assert.ok(soloSetup.includes('id="bootcamp-map-list"'), 'Play vs. AI includes scrollable map list');
  assert.ok(soloSetup.includes('id="bootcamp-map-name"') && soloSetup.includes('id="bootcamp-map-patches"') && soloSetup.includes('id="bootcamp-map-tag"'));

  const mpLobby = html.slice(html.indexOf('id="screen-multiplayer"'), html.indexOf('id="screen-leaderboard"'));
  assert.ok(mpLobby.includes('id="mp-map-trigger"'), '1v1 P2P Lobby includes collapsible map trigger button');
  assert.ok(mpLobby.includes('id="mp-map-dropdown"'), '1v1 P2P Lobby includes dropdown overlay panel');
  assert.ok(mpLobby.includes('id="mp-map-canvas"'), '1v1 P2P Lobby includes 2D minimap preview canvas');
  assert.ok(mpLobby.includes('id="mp-map-list"'), '1v1 P2P Lobby includes map list');
  assert.ok(mpLobby.includes('id="mp-map-role-note"') && mpLobby.includes('id="mp-map-patches"') && mpLobby.includes('id="mp-map-tag"'));

  assert.ok(html.includes('overscroll-behavior: contain;') && html.includes('touch-action: pan-y;') && html.includes('-webkit-overflow-scrolling: touch;'), 'Dropdown scroll container enforces mobile and desktop smooth scrolling CSS');
  assert.ok(html.includes('button.map-choice-btn') && html.includes('touch-action: pan-y !important;'), 'Map option buttons explicitly override global button touch-action: none for mobile touch swiping');
  assert.ok(html.includes('isInsideMapDropdownTarget(e.target)') && html.includes('const stopScrollLeak = (e) => { e.stopPropagation(); };'), 'Dropdown isolates touch/wheel events from global preventDefault handlers');

  // 3. Match initialization passes selected mapId cleanly in solo and PvP
  assert.ok(html.includes('world = createInitialWorld(chosenFaction, chosenDifficulty, { mapId: chosenMapId })'), 'startNewMatch initializes world using chosenMapId');
  assert.ok(html.includes('world = createInitialWorld(hostFaction, \'medium\', { isPvp: true, enemyFaction: guestFaction, mapId: resolvedMapId })'), 'startPvpMatch initializes world using resolvedMapId');

  // 4. P2P lobby sync helpers: Host broadcasts mapId, Guest updates & keeps Host authoritative
  const hostLobbyMsg = RTSCore.buildLobbySyncPayload({ faction: 'bio', role: 'host', mapId: 'the_rift_core', version: RTSCore.APP_VERSION });
  assert.equal(hostLobbyMsg.mapId, 'the_rift_core');
  assert.equal(hostLobbyMsg.faction, 'bio');

  const guestLobbyMsg = RTSCore.buildLobbySyncPayload({ faction: 'tech', role: 'guest', mapId: 'shattered_spire', version: RTSCore.APP_VERSION });
  assert.equal(guestLobbyMsg.mapId, undefined, 'Guest lobby updates never broadcast an authoritative mapId');

  const guestMpState: any = { role: 'guest', hostFaction: 'tech', guestFaction: 'tech', mapId: RTSCore.DEFAULT_MAP_ID, peerConnected: false };
  RTSCore.applyIncomingLobbyState(guestMpState, hostLobbyMsg);
  assert.equal(guestMpState.peerConnected, true);
  assert.equal(guestMpState.hostFaction, 'bio');
  assert.equal(guestMpState.mapId, 'the_rift_core', 'Guest lobby automatically adopts host-selected mapId');

  const hostMpState: any = { role: 'host', hostFaction: 'bio', guestFaction: 'tech', mapId: 'vitae_basin', peerConnected: false };
  RTSCore.applyIncomingLobbyState(hostMpState, { role: 'guest', faction: 'tech', mapId: 'relay_cross' });
  assert.equal(hostMpState.mapId, 'vitae_basin', 'Host lobby map selection cannot be overridden by guest packet');

  assert.equal(RTSCore.resolveStartMapId({ mapId: 'hive_carapace_crossing' }, 'sector_7_conduit'), 'hive_carapace_crossing');
  assert.equal(RTSCore.resolveStartMapId({ mapId: 'nonexistent' }, 'sector_7_conduit'), RTSCore.DEFAULT_MAP_ID);
});

test('61. MAP_THEMES provides 15 distinct dark low-glare palettes and canvas renderers read theme colors dynamically', () => {
  const expectedNames = [
    'Deep Orbital',
    'Crimson Caldera',
    'Vitae Mire',
    'Void Nebula',
    'Radian Dusk',
    'Cryo Shelf',
    'Rust Foundry',
    'Chitin Hive',
    'Blighted Ash',
    'Solar Eclipse',
    'Cobalt Trench',
    'Sulfur Wastes',
    'Ghost Sector',
    'Blood Moon',
    'Neon Rift'
  ];

  assert.equal(RTSCore.DEFAULT_THEME_ID, 'deep_orbital');
  assert.ok(Array.isArray(RTSCore.MAP_THEMES), 'MAP_THEMES is exported as an array');
  assert.equal(RTSCore.MAP_THEMES.length, 15, 'MAP_THEMES defines exactly 15 themes');
  assert.deepEqual(
    Array.from(RTSCore.MAP_THEMES.map((t: any) => t.name)),
    expectedNames,
    'MAP_THEMES includes all 15 requested palette names in order'
  );

  const seenIds = new Set<string>();
  const seenBgs = new Set<string>();
  for (const theme of RTSCore.MAP_THEMES) {
    assert.ok(theme.id && typeof theme.id === 'string' && !seenIds.has(theme.id), `Unique theme id: ${theme.id}`);
    seenIds.add(theme.id);
    for (const key of ['bg', 'grid', 'rings', 'craters', 'obstacleFill', 'obstacleStroke']) {
      assert.ok(typeof theme[key] === 'string' && theme[key].trim().length > 0, `Theme ${theme.id} defines ${key}`);
    }

    const bgRgb = RTSCore.parseColorRgb(theme.bg);
    const obsRgb = RTSCore.parseColorRgb(theme.obstacleFill);
    const gridRgb = RTSCore.parseColorRgb(theme.grid);
    const ringRgb = RTSCore.parseColorRgb(theme.rings);
    const craterRgb = RTSCore.parseColorRgb(theme.craters);
    seenBgs.add(`${bgRgb.r},${bgRgb.g},${bgRgb.b}`);

    // Low-glare tactical ground check (max RGB channel <= 46)
    const maxBgChan = Math.max(bgRgb.r, bgRgb.g, bgRgb.b);
    assert.ok(maxBgChan <= 46, `Theme ${theme.name} ground bg (${theme.bg}) stays dark/low-glare (max=${maxBgChan})`);

    // Obstacle fill contrasts clearly with ground bg
    const bgObsDist = Math.hypot(obsRgb.r - bgRgb.r, obsRgb.g - bgRgb.g, obsRgb.b - bgRgb.b);
    assert.ok(bgObsDist >= 22, `Theme ${theme.name} obstacleFill (${theme.obstacleFill}) contrasts with bg (${theme.bg}), dist=${bgObsDist.toFixed(1)}`);

    // Low-opacity atmospheric layers keep units, health bars & orange crystals 100% readable
    assert.ok(gridRgb.a > 0 && gridRgb.a <= 0.15, `Theme ${theme.name} grid uses low opacity (${gridRgb.a})`);
    assert.ok(ringRgb.a > 0 && ringRgb.a <= 0.20, `Theme ${theme.name} rings use subtle opacity (${ringRgb.a})`);
    assert.ok(craterRgb.a > 0 && craterRgb.a <= 0.10, `Theme ${theme.name} craters use muted opacity (${craterRgb.a})`);

    assert.equal(RTSCore.getMapTheme(theme.id).id, theme.id);
  }
  assert.ok(seenBgs.size >= 14, 'Themes have distinct base ground colors');
  assert.equal(RTSCore.getMapTheme('missing_theme').id, 'deep_orbital', 'Unknown theme falls back to Deep Orbital');

  // Works cleanly on all 10 maps without altering gameplay world state or costs
  const maps = RTSCore.getMapList();
  for (let i = 0; i < maps.length; i++) {
    const m: any = maps[i];
    const themeObj: any = RTSCore.MAP_THEMES[i % RTSCore.MAP_THEMES.length];
    const testWorld: any = RTSCore.createInitialWorld('tech', 'medium', { mapId: m.id, themeId: themeObj.id });
    assert.equal(testWorld.mapId, m.id);
    assert.equal(testWorld.themeId, themeObj.id);
    assert.equal(testWorld.nodes.length, m.mineralPatches.length * 4);
  }

  // Verify terrain, minimap, and preview renderers read theme properties dynamically
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const buildTerrainFn = html.slice(html.indexOf('function buildTerrainTexture'), html.indexOf('buildTerrainTexture(DEFAULT_MAP_ID'));
  for (const prop of ['theme.bg', 'theme.grid', 'theme.rings', 'theme.craters', 'theme.obstacleFill', 'theme.obstacleStroke']) {
    assert.ok(buildTerrainFn.includes(prop), `buildTerrainTexture reads ${prop} dynamically`);
  }
  assert.ok(!buildTerrainFn.includes("'#141e2b'"), 'buildTerrainTexture removes hardcoded #141e2b background');
  assert.ok(!buildTerrainFn.includes("'#3a4c64'"), 'buildTerrainTexture removes hardcoded #3a4c64 obstacle gradient');

  const minimapFn = html.slice(html.indexOf('function renderMinimap()'), html.indexOf('function drawRallyFlag'));
  assert.ok(minimapFn.includes('activeTheme.bg') && minimapFn.includes('activeTheme.obstacleFill'), 'renderMinimap uses activeTheme colors');

  const sceneFn = html.slice(html.indexOf('function renderScene(time)'), html.indexOf('2. Subtle player vision rings'));
  assert.ok(sceneFn.includes('activeTheme.bg') && sceneFn.includes('renderedTerrainKey !== desiredTerrainKey'), 'renderScene uses activeTheme backdrop and rebuilds terrain on theme change');
});

test('62. Random non-repeating map theme cycler persists last theme, syncs over P2P lobby/start, and updates minimap bg/obstacleFill', () => {
  const backing = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    removeItem: (k: string) => { backing.delete(k); }
  };

  // Seed initial persisted theme and verify 100 consecutive draws never repeat back-to-back
  RTSCore.saveLastPlayedThemeId('deep_orbital', mockStorage);
  assert.equal(RTSCore.readLastPlayedThemeId(mockStorage), 'deep_orbital');

  let prevId = 'deep_orbital';
  let seed = 1337;
  const detRng = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const seen = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const picked: any = RTSCore.pickNextRandomMapTheme({ storageAdapter: mockStorage, rng: detRng });
    assert.notEqual(picked.id, prevId, `Draw #${i} must never repeat previous theme (${prevId})`);
    assert.equal(RTSCore.readLastPlayedThemeId(mockStorage), picked.id, 'Persists latest themeId to localStorage');
    assert.equal(backing.get(RTSCore.LAST_THEME_STORAGE_KEY), picked.id);
    seen.add(picked.id);
    prevId = picked.id;
  }
  assert.equal(seen.size, 15, 'Cycler visits all 15 MAP_THEMES');

  // Edge RNG bounds: always skips current persisted theme cleanly
  RTSCore.saveLastPlayedThemeId('neon_rift', mockStorage);
  assert.notEqual(RTSCore.pickNextRandomMapTheme({ storageAdapter: mockStorage, rng: () => 0.999999 }).id, 'neon_rift');
  RTSCore.saveLastPlayedThemeId('deep_orbital', mockStorage);
  assert.notEqual(RTSCore.pickNextRandomMapTheme({ storageAdapter: mockStorage, rng: () => 0 }).id, 'deep_orbital');

  // P2P payload & state sync for themeId alongside mapId
  const hostLobbyPayload = RTSCore.buildLobbySyncPayload({
    faction: 'tech',
    role: 'host',
    mapId: 'the_rift_core',
    themeId: 'vitae_mire',
    version: RTSCore.APP_VERSION
  });
  assert.equal(hostLobbyPayload.mapId, 'the_rift_core');
  assert.equal(hostLobbyPayload.themeId, 'vitae_mire');

  const guestLobbyPayload = RTSCore.buildLobbySyncPayload({
    faction: 'bio',
    role: 'guest',
    mapId: 'relay_cross',
    themeId: 'crimson_caldera',
    version: RTSCore.APP_VERSION
  });
  assert.equal(guestLobbyPayload.themeId, undefined, 'Guest packets never authoritatively broadcast themeId');

  const guestState: any = { role: 'guest', hostFaction: 'tech', guestFaction: 'bio', mapId: RTSCore.DEFAULT_MAP_ID, themeId: null, peerConnected: false };
  RTSCore.applyIncomingLobbyState(guestState, hostLobbyPayload);
  assert.equal(guestState.themeId, 'vitae_mire', 'Guest adopts host themeId from lobby payload');

  const hostState: any = { role: 'host', hostFaction: 'tech', guestFaction: 'bio', mapId: 'vitae_basin', themeId: 'crimson_caldera', peerConnected: false };
  RTSCore.applyIncomingLobbyState(hostState, { role: 'guest', faction: 'bio', mapId: 'relay_cross', themeId: 'neon_rift' });
  assert.equal(hostState.themeId, 'crimson_caldera', 'Guest cannot override host themeId');

  assert.equal(RTSCore.resolveStartThemeId({ themeId: 'blood_moon' }, 'deep_orbital'), 'blood_moon');
  assert.equal(RTSCore.resolveStartThemeId({}, 'solar_eclipse'), 'solar_eclipse');

  // Verify index.html wires cycler in solo/Skirmish startNewMatch, P2P host start & guest onStart, and minimap bg/obstacleFill
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  const startMatchFn = html.slice(html.indexOf('function startNewMatch('), html.indexOf('function startPvpPingPolling('));
  assert.ok(startMatchFn.includes('pickNextRandomMapTheme()'), 'startNewMatch rolls non-repeating random theme');
  assert.ok(startMatchFn.includes('world.themeId = activeThemeId;'), 'startNewMatch assigns rolled themeId to world');

  const mpStartSlice = html.slice(html.indexOf("document.getElementById('btn-mp-start')"), html.indexOf("document.getElementById('btn-open-leaderboard')"));
  assert.ok(mpStartSlice.includes('const rolledTheme = pickNextRandomMapTheme();'), '1v1 P2P host rolls random non-repeating theme on match start');
  assert.ok(mpStartSlice.includes('themeId') && mpStartSlice.includes('sendStart({ hostFaction: hostF, guestFaction: guestF, mapId, themeId'), '1v1 P2P host sends themeId alongside mapId on start');

  const onStartSlice = html.slice(html.indexOf('onStart(payload)'), html.indexOf('onEvent(evt)'));
  assert.ok(onStartSlice.includes('resolveStartThemeId(payload'), '1v1 P2P guest resolves host themeId from start payload');
  assert.ok(onStartSlice.includes('saveLastPlayedThemeId(nextThemeId)'), '1v1 P2P guest records synced themeId so next local game avoids repeating it');

  const minimapFn = html.slice(html.indexOf('function renderMinimap()'), html.indexOf('function drawRallyFlag'));
  assert.ok(minimapFn.includes('mCtx.fillStyle = activeTheme.bg;'), 'renderMinimap uses activeTheme.bg directly');
  assert.ok(minimapFn.includes('mCtx.fillStyle = activeTheme.obstacleFill;'), 'renderMinimap uses activeTheme.obstacleFill');
  assert.ok(minimapFn.includes('minimapWrapEl.style.background = activeTheme.bg;'), 'minimap wrapper background tracks activeTheme.bg');
});




