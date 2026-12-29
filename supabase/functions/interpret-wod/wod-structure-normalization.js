const key = value => String(value || "").toLocaleLowerCase().normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");

function resolver(movements) {
  const ids = new Set();
  const names = new Map();
  for (const movement of movements) {
    if (typeof movement?.id !== "string" || !movement.id) continue;
    ids.add(movement.id);
    const name = key(movement.name);
    if (name) names.set(name, [...(names.get(name) || []), movement.id]);
  }
  return value => {
    if (typeof value !== "string" || !value.trim()) return null;
    if (ids.has(value)) return value;
    const matches = names.get(key(value)) || [];
    return matches.length === 1 ? matches[0] : null;
  };
}

export function normalizeRoundMovementAliases(workout) {
  const movements = Array.isArray(workout?.movements) ? workout.movements : [];
  if (!movements.length) return workout;
  const resolve = resolver(movements);
  const catalogue = new Map(movements.map(movement => [movement?.id, movement]));
  let converted = 0;
  const convert = entry => {
    const refs = typeof entry === "string" ? [entry] :
      [entry?.movementId, entry?.id, entry?.name, entry?.title, entry?.value];
    const movementId = refs.map(resolve).find(Boolean);
    if (!movementId) return null;
    const base = catalogue.get(movementId);
    const rawReps = entry && typeof entry === "object"
      ? entry.prescription ?? entry.reps ?? entry.repetitions : null;
    const prescription = typeof rawReps === "string" ? rawReps
      : typeof rawReps === "number" && Number.isFinite(rawReps) ? String(rawReps)
      : typeof base?.prescription === "string" ? base.prescription : null;
    const rawLoad = entry && typeof entry === "object" ? entry.load ?? entry.weight : null;
    const load = typeof rawLoad === "string" ? rawLoad
      : typeof base?.load === "string" ? base.load : null;
    return { type: "movement", movementId, prescription, load };
  };
  const visit = nodes => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (node?.type === "rounds") {
        if ((!Array.isArray(node.items) || !node.items.length) &&
            Array.isArray(node.movements) && node.movements.length) {
          const items = node.movements.map(convert);
          if (items.every(Boolean)) {
            node.items = items;
            delete node.movements;
            converted++;
          }
        }
        visit(node.items);
      } else if (node?.type === "choice") {
        for (const alternative of node.alternatives || []) visit(alternative?.items);
      }
    }
  };
  const structure = workout?.structure;
  if (["sequence", "rounds", "chipper"].includes(structure?.type)) visit(structure.items);
  else if (structure?.type === "ladder") for (const step of structure.steps || []) visit(step?.items);
  else if (structure?.type === "sections") for (const section of structure.sections || []) visit(section?.structure?.items);
  if (converted) console.info("Round movement aliases canonicalized", { rounds: converted });
  return workout;
}


/**
 * Rebuilds the empty SET 1..N headers produced for an explicit "on/off x N sets"
 * workout. Only repairs the exact two-movement DU + Hang Power Clean & Jerk
 * pattern when the descending DU prescription is written in the source.
 */
export function normalizeEmptyOnOffSetGroups(workout, timer, sourceText = "") {
  const structure = workout?.structure;
  const groups = structure?.items;
  const movements = Array.isArray(workout?.movements) ? workout.movements : [];
  const blocks = Array.isArray(timer?.blocks) ? timer.blocks : [];
  const onOff = String(sourceText).match(/\b(\d+)\s*(?:'|min(?:ute)?s?)?\s*on\s+(\d+)\s*(?:'|min(?:ute)?s?)?\s*off\b[\s.,;]*(?:x|×)\s*(\d+)\s*(?:sets?|series|rondas?)\b/i);
  if (!onOff || workout?.format !== "intervals" || structure?.type !== "sequence" ||
      !Array.isArray(groups) || !movements.length || blocks.length !== 1 ||
      blocks[0]?.type !== "intervals" || blocks[0].rounds !== Number(onOff[3]) ||
      blocks[0].workSeconds !== Number(onOff[1]) * 60 ||
      blocks[0].restSeconds !== Number(onOff[2]) * 60) return workout;

  const count = Number(onOff[3]);
  const emptyHeaders = groups.length === count && groups.every((group, index) =>
    group?.type === "rounds" && group.count === 1 &&
    new RegExp("^SET\\s+" + (index + 1) + "$", "i").test(String(group.label || "").trim()) &&
    (!Array.isArray(group.items) || group.items.length === 0));
  if (!emptyHeaders) return workout;

  const doubleUnders = movements.find(movement => /double\\s*unders?/i.test(String(movement?.name || "")));
  const cleanAndJerk = movements.find(movement => /hang\\s+power\\s+clean\\s*(?:and|&)\\s*jerk/i.test(String(movement?.name || "")));
  if (!doubleUnders?.id || !cleanAndJerk?.id) return workout;

  const progressionLine = String(sourceText).split(/\r?\n/).find(line =>
    /double\\s*unders?/i.test(line) && /\\d+\\s*[-–—]\\s*\\d+/.test(line));
  const progressionMatch = progressionLine?.match(/(\\d+(?:\\s*[-–—]\\s*\\d+){1,})/);
  if (!progressionMatch) return workout;
  const repetitions = progressionMatch[1].split(/\\s*[-–—]\\s*/).map(Number);
  if (repetitions.length !== count || repetitions.some((value, index) =>
    !Number.isInteger(value) || value <= 0 || (index > 0 && value >= repetitions[index - 1]))) return workout;

  const items = groups.map((group, index) => ({
    ...group,
    items: [
      { type: "movement", movementId: doubleUnders.id, prescription: String(repetitions[index]), load: doubleUnders.load ?? null },
      { type: "movement", movementId: cleanAndJerk.id, prescription: "MAX", load: cleanAndJerk.load ?? null },
    ],
  }));
  console.info("On/off set groups rebuilt from explicit descending DU source", {
    sets: count, workSeconds: blocks[0].workSeconds, restSeconds: blocks[0].restSeconds,
  });
  return { ...workout, structure: { ...structure, items } };
}

export function normalizeRestStructureNodes(workout) {
  const visit = nodes => {
    if (!Array.isArray(nodes)) return;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const restHeader = node?.type === "rounds" &&
        /^(?:rest|descanso)\b/i.test(String(node.label || "").trim());
      if (node?.type === "rest" || restHeader) {
        const label = typeof node.label === "string" && node.label.trim() ? node.label.trim() : "Descanso";
        const explicit = Number(node.durationSeconds);
        const match = label.match(/(\d+)\s*(?:min(?:ute)?s?|m)\b/i);
        const seconds = Number.isInteger(explicit) && explicit > 0
          ? explicit : match ? Number(match[1]) * 60 : null;
        if (Number.isInteger(seconds) && seconds > 0) nodes[i] = { type: "rest", label, durationSeconds: seconds };
      } else if (node?.type === "rounds") visit(node.items);
      else if (node?.type === "choice") for (const alternative of node.alternatives || []) visit(alternative?.items);
    }
  };
  const structure = workout?.structure;
  if (["sequence", "rounds", "chipper"].includes(structure?.type)) visit(structure.items);
  else if (structure?.type === "ladder") for (const step of structure.steps || []) visit(step?.items);
  else if (structure?.type === "sections") for (const section of structure.sections || []) visit(section?.structure?.items);
  return workout;
}

export function nestFlatMovementsUnderEmptyRoundHeaders(workout, sourceText = "") {
  const structure = workout?.structure;
  const nodes = structure?.items;
  const movements = Array.isArray(workout?.movements) ? workout.movements : [];
  if (!["sequence", "chipper"].includes(structure?.type) || !Array.isArray(nodes)) return workout;

  // Some correction responses repeat the same empty "N ROUNDS" header before
  // each movement. Rebuild one populated round group only when the source itself
  // gives an unambiguous Cash Out boundary; keep Cash In and Cash Out outside it.
  const source = key(sourceText);
  const cashOutAt = source.indexOf("cashout");
  if (cashOutAt >= 0) {
    for (let start = 0; start < nodes.length; start++) {
      const header = nodes[start];
      if (header?.type !== "rounds" || !Number.isInteger(header.count) || header.count < 2 ||
          (Array.isArray(header.items) && header.items.length)) continue;
      let end = start;
      while (end < nodes.length && nodes[end]?.type === "rounds" &&
          nodes[end].count === header.count && key(nodes[end].label) === key(header.label) &&
          (!Array.isArray(nodes[end].items) || !nodes[end].items.length)) end++;
      const trailing = nodes.slice(end);
      if (!trailing.length || trailing.some(node => node?.type !== "movement")) continue;
      const positions = trailing.map(node => {
        const movement = movements.find(item => item?.id === node.movementId);
        const name = key(movement?.name);
        return name ? source.indexOf(name) : -1;
      });
      if (positions.some(position => position < 0) ||
          positions.some((position, index) => index > 0 && position <= positions[index - 1])) continue;
      const cashOutIndex = positions.findIndex(position => position > cashOutAt);
      if (cashOutIndex <= 0 || positions.slice(cashOutIndex).some(position => position < cashOutAt)) continue;
      const workItems = trailing.slice(0, cashOutIndex);
      const cashOutItems = trailing.slice(cashOutIndex);
      const repaired = [
        ...nodes.slice(0, start),
        { ...header, items: workItems },
        ...cashOutItems,
      ];
      console.info("Empty round header populated from source Cash Out boundary", {
        rounds: header.count, movementsInRound: workItems.length, cashOutMovements: cashOutItems.length,
      });
      return { ...workout, structure: { ...structure, items: repaired } };
    }
  }

  if (!nodes.some(node => node?.type === "rounds" && (!Array.isArray(node.items) || !node.items.length))) return workout;
  const result = [];
  let active = null;
  let changed = false;
  const flush = () => {
    if (!active) return true;
    if (!active.items.length) return false;
    result.push(active);
    active = null;
    return true;
  };
  for (const node of nodes) {
    if (node?.type === "rest") {
      if (!flush()) return workout;
      result.push(node);
      changed = true;
    } else if (node?.type === "rounds" && (!Array.isArray(node.items) || !node.items.length)) {
      if (!flush() || /^(?:rest|descanso)\b/i.test(String(node.label || "").trim())) return workout;
      active = { ...node, items: [] };
      changed = true;
    } else if (active && (node?.type === "movement" || node?.type === "choice")) {
      active.items.push(node);
      changed = true;
    } else if (active && node?.type === "rounds" && Array.isArray(node.items) && node.items.length) {
      if (!flush()) return workout;
      result.push(node);
    } else if (active) {
      return workout;
    } else {
      if (node?.type === "movement" || node?.type === "choice") return workout;
      result.push(node);
    }
  }
  if (!flush() || !changed) return workout;
  console.info("Flat movements nested under round headers", {
    rounds: result.filter(node => node?.type === "rounds").length,
    movementsPerRound: result.filter(node => node?.type === "rounds").map(round => round.items?.length || 0),
  });
  return { ...workout, structure: { ...structure, items: result } };
}

export function canonicalizeAmrapBlockNodes(workout) {
  const visit = nodes => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      if (node.type === "amrap" && Array.isArray(node.items) && node.items.length > 0) {
        const count = Number.isInteger(node.count) && node.count > 0 ? node.count : 1;
        node.type = "rounds";
        node.count = count;
        delete node.movements;
      }
      if (node.type === "rounds") visit(node.items);
      else if (node.type === "choice" && Array.isArray(node.alternatives)) {
        for (const alternative of node.alternatives) visit(alternative?.items);
      }
    }
  };
  const structure = workout?.structure;
  if (["sequence", "rounds", "chipper"].includes(structure?.type)) visit(structure.items);
  else if (structure?.type === "ladder" && Array.isArray(structure.steps)) {
    for (const step of structure.steps) visit(step?.items);
  } else if (structure?.type === "sections" && Array.isArray(structure.sections)) {
    for (const section of structure.sections) visit(section?.structure?.items);
  }
  return workout;
}


export function normalizeEmomStructure(workout) {
  if (!["emom", "e2mom"].includes(workout?.format)) return workout;
  const structure = workout.structure;
  if (!structure || typeof structure !== "object") return workout;

  // An EMOM's duration/interval count belongs to the timer, not a rounds
  // container. Some model responses incorrectly mirror the timer rounds here.
  if (structure.type === "rounds" && Array.isArray(structure.items) && structure.items.length) {
    workout.structure = { type: "sequence", items: structure.items };
  }

  const removeRestSlots = items => {
    if (!Array.isArray(items)) return [];
    return items.flatMap(node => {
      if (node?.type === "rest") return [];
      if (node?.type === "rounds") {
        const nested = removeRestSlots(node.items);
        return nested.length ? [{ ...node, items: nested }] : [];
      }
      if (node?.type === "choice") {
        const alternatives = (node.alternatives || []).map(option => ({
          ...option, items: removeRestSlots(option.items),
        })).filter(option => option.items.length);
        return alternatives.length ? [{ ...node, alternatives }] : [];
      }
      return [node];
    });
  };

  if (["sequence", "chipper"].includes(workout.structure?.type)) {
    workout.structure = {
      ...workout.structure,
      items: removeRestSlots(workout.structure.items),
    };
  }
  return workout;
}

export function ensureEmomRestIntervalLabel(labels, sourceText) {
  if (!Array.isArray(labels) || !labels.length ||
      !/\b(rest|descanso)\b/i.test(String(sourceText || ""))) return labels;
  const alreadyIncluded = labels.some(label => /^\s*(?:rest|descanso)\b/i.test(String(label || "")));
  return alreadyIncluded ? labels : [...labels, "DESCANSO"];
}
