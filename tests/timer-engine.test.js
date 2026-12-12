import test from "node:test";
import assert from "node:assert/strict";
import { TimerEngine, TimerError } from "../src/timer-engine.js";
import { buildTimerPlan } from "../src/timer-plan-builder.js";

function clock() {
  let value = 0;
  return { now: () => value, set: v => { value = v; }, advance: ms => { value += ms; } };
}
const plan = (...blocks) => ({ type: "sequence", label: "Test", blocks });

test("countdown completes at duration", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countdown",label:"AMRAP",durationSeconds:60}), {now:c.now});
  timer.start(); c.advance(59999);
  assert.equal(timer.tick().state, "running");
  c.advance(1);
  assert.equal(timer.tick().state, "completed");
  assert.equal(timer.snapshot().completionReason, "plan_completed");
});

test("pause and resume preserve elapsed time", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countdown",label:"Work",durationSeconds:10}), {now:c.now});
  timer.start(); c.advance(3000); timer.pause();
  assert.equal(timer.snapshot().phaseElapsedMs, 3000);
  c.advance(5000); timer.resume(); c.advance(6999);
  assert.equal(timer.tick().state, "running");
  c.advance(1);
  assert.equal(timer.tick().state, "completed");
});

test("count-up can finish manually", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countup",label:"For Time",timeCapSeconds:null,rounds:5}), {now:c.now});
  assert.equal(timer.snapshot().round, null, "target rounds are not live round progress");
  timer.start(); c.advance(12345);
  assert.equal(timer.snapshot().round, null);
  const result = timer.finish();
  assert.equal(result.state, "completed");
  assert.equal(result.completionReason, "user_finished");
  assert.equal(result.totalElapsedMs, 12345);
});

test("count-up reaches cap and is distinguished from finish", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countup",label:"For Time",timeCapSeconds:10,rounds:null}), {now:c.now});
  timer.start(); c.advance(11000);
  assert.equal(timer.tick().state, "capped");
  assert.equal(timer.snapshot().completionReason, "time_cap_reached");
});

test("EMOM advances intervals and catches up after delayed tick", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"emom",label:"EMOM",durationSeconds:180,intervalSeconds:60,rounds:3}), {now:c.now});
  timer.start(); c.advance(125000);
  const s = timer.tick();
  assert.equal(s.state, "running");
  assert.equal(s.round.current, 3);
  assert.equal(s.phaseRemainingMs, 55000);
});

test("EMOM repeats its minute labels and marks programmed rest", () => {
  const timer = new TimerEngine(plan({
    type:"emom", label:"EMOM", durationSeconds:240, intervalSeconds:60, rounds:4,
    intervalLabels:["Ski","Handstand Walk","Burpee Box Jump Over","DESCANSO"]
  }), {now:()=>0});
  assert.deepEqual(timer.phases.map(phase => [phase.label, phase.phase, phase.round]), [
    ["Ski","work",1],
    ["Handstand Walk","work",2],
    ["Burpee Box Jump Over","work",3],
    ["DESCANSO","rest",4]
  ]);
});

test("intervals do not add a final rest", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"intervals",label:"Tabata",rounds:2,workSeconds:20,restSeconds:10,startWithRest:false}), {now:c.now});
  assert.equal(timer.phases.length, 3);
  timer.start(); c.advance(50000);
  assert.equal(timer.tick().state, "completed");
  assert.equal(timer.snapshot().totalElapsedMs, 50000);
});

test("nested repeat and sequence execute in order", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"repeat",label:"2 rounds",repeatCount:2,blocks:[
    {type:"countdown",label:"A",durationSeconds:1},
    {type:"rest",label:"Rest",durationSeconds:1}
  ]}), {now:c.now});
  assert.equal(timer.phases.length, 4);
  timer.start(); c.advance(4000);
  assert.equal(timer.tick().state, "completed");
});

test("skip is rejected unless explicitly allowed", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countdown",label:"No skip",durationSeconds:10}), {now:c.now});
  timer.start();
  assert.equal(timer.skip().blockLabel, "No skip");
  assert.equal(timer.snapshot().state, "running");
});

test("skip advances an allowed block", () => {
  const c = clock();
  const timer = new TimerEngine(plan(
    {type:"countdown",label:"Warm-up",durationSeconds:60,allowSkip:true},
    {type:"countdown",label:"WOD",durationSeconds:120}
  ), {now:c.now});
  timer.start();
  assert.equal(timer.skip().blockLabel, "WOD");
});

test("invalid EMOM arithmetic is rejected", () => {
  assert.throws(() => new TimerEngine(plan({type:"emom",label:"Bad",durationSeconds:100,intervalSeconds:60,rounds:2}), {now:()=>0}), TimerError);
});

test("zero-rest intervals create only work phases", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"intervals",label:"Work",rounds:3,workSeconds:5,restSeconds:0,startWithRest:false}), {now:c.now});
  assert.equal(timer.phases.length, 3);
  timer.start(); c.advance(15000);
  assert.equal(timer.tick().state, "completed");
});

test("reset returns to idle and clears elapsed time", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countdown",label:"Test",durationSeconds:20}), {now:c.now});
  timer.start(); c.advance(5000); timer.reset();
  assert.equal(timer.snapshot().state, "idle");
  assert.equal(timer.snapshot().phaseElapsedMs, 0);
});


test("skip at an expired phase boundary does not skip the next block", () => {
  const c = clock();
  const timer = new TimerEngine(plan(
    {type:"countdown",label:"Skippable",durationSeconds:1,allowSkip:true},
    {type:"countdown",label:"Next",durationSeconds:20,allowSkip:true}
  ), {now:c.now});
  timer.start(); c.advance(1000);
  assert.equal(timer.skip().blockLabel, "Next");
  assert.equal(timer.snapshot().phaseElapsedMs, 0);
});

test("finish at or after a count-up cap records cap, not manual finish", () => {
  const c = clock();
  const timer = new TimerEngine(plan({type:"countup",label:"For Time",timeCapSeconds:5,rounds:null}), {now:c.now});
  timer.start(); c.advance(5000);
  assert.equal(timer.finish().state, "capped");
  assert.equal(timer.snapshot().completionReason, "time_cap_reached");
});

import { getCountdownCueSecond } from "../src/audio-cues.js";

test("Tabata work phase only cues in the final three seconds", () => {
  const snapshot = { state:"running", blockType:"intervals", phase:"work", phaseRemainingMs:10000 };
  assert.equal(getCountdownCueSecond(snapshot), null);
  snapshot.phaseRemainingMs = 3000;
  assert.equal(getCountdownCueSecond(snapshot), 3);
  snapshot.phaseRemainingMs = 2000;
  assert.equal(getCountdownCueSecond(snapshot), 2);
  snapshot.phaseRemainingMs = 1000;
  assert.equal(getCountdownCueSecond(snapshot), 1);
});

test("Tabata rest phase uses the same final-three-second cues", () => {
  const snapshot = { state:"running", blockType:"rest", phase:"rest", phaseRemainingMs:10000 };
  assert.equal(getCountdownCueSecond(snapshot), null);
  snapshot.phaseRemainingMs = 3000;
  assert.equal(getCountdownCueSecond(snapshot), 3);
  snapshot.phaseRemainingMs = 2000;
  assert.equal(getCountdownCueSecond(snapshot), 2);
  snapshot.phaseRemainingMs = 1000;
  assert.equal(getCountdownCueSecond(snapshot), 1);
});

test("all timed phases cue only in the final three seconds", () => {
  const snapshot = { state:"running", blockType:"countdown", phase:null, phaseRemainingMs:10000 };
  assert.equal(getCountdownCueSecond(snapshot), null);
  snapshot.phaseRemainingMs = 4000;
  assert.equal(getCountdownCueSecond(snapshot), null);
  snapshot.phaseRemainingMs = 3000;
  assert.equal(getCountdownCueSecond(snapshot), 3);
  snapshot.phaseRemainingMs = 2000;
  assert.equal(getCountdownCueSecond(snapshot), 2);
  snapshot.phaseRemainingMs = 1000;
  assert.equal(getCountdownCueSecond(snapshot), 1);
});

test("count-up exposes timed stages and changes stage at the exact boundary", () => {
  const c = clock();
  const timer = new TimerEngine(plan({
    type:"countup",label:"Running clock",timeCapSeconds:660,rounds:null,
    stages:[
      {label:"Bike Erg",durationSeconds:300},
      {label:"Clean & Jerk + Snatch",durationSeconds:360}
    ]
  }), {now:c.now});
  timer.start();
  assert.equal(timer.snapshot().stageIndex, 0);
  assert.equal(timer.snapshot().stageLabel, "Bike Erg");
  c.advance(299999);
  assert.equal(timer.tick().stageIndex, 0);
  c.advance(1);
  const next = timer.tick();
  assert.equal(next.stageIndex, 1);
  assert.equal(next.stageLabel, "Clean & Jerk + Snatch");
  assert.equal(next.stageElapsedMs, 0);
  c.advance(1000);
  timer.pause();
  assert.equal(timer.snapshot().stageIndex, 1);
  assert.equal(timer.snapshot().stageElapsedMs, 1000);
});

test("count-up rejects stages whose durations do not match the time cap", () => {
  assert.throws(() => new TimerEngine(plan({
    type:"countup",label:"Running clock",timeCapSeconds:660,rounds:null,
    stages:[{label:"Bike Erg",durationSeconds:300},{label:"Lifts",durationSeconds:300}]
  }), {now:()=>0}), error => error instanceof TimerError && error.code === "INVALID_STAGES");
});

test("count-up stages are inactive before start and after time cap", () => {
  const c = clock();
  const timer = new TimerEngine(plan({
    type:"countup",label:"Running clock",timeCapSeconds:10,rounds:null,
    stages:[{label:"A",durationSeconds:5},{label:"B",durationSeconds:5}]
  }), {now:c.now});
  assert.equal(timer.snapshot().stageIndex, null);
  timer.start();
  c.advance(10000);
  assert.equal(timer.tick().state, "capped");
  assert.equal(timer.snapshot().stageIndex, null);
});


test("a capped For Time block automatically advances to the next timed section", () => {
  const c = clock();
  const timer = new TimerEngine(plan(
    {type:"countup",label:"Parte A · For Time",timeCapSeconds:480,rounds:null},
    {type:"countdown",label:"Parte B · Buscar 1RM",durationSeconds:300}
  ), {now:c.now});
  timer.start(); c.advance(480000);
  const partB = timer.tick();
  assert.equal(partB.state, "running");
  assert.equal(partB.blockIndex, 1);
  assert.equal(partB.blockType, "countdown");
  assert.equal(partB.blockLabel, "Parte B · Buscar 1RM");
  assert.equal(partB.phaseElapsedMs, 0);
  assert.equal(partB.phaseRemainingMs, 300000);
  assert.equal(partB.totalElapsedMs, 480000);
  c.advance(300000);
  assert.equal(timer.tick().state, "completed");
});

test("finishing For Time early automatically starts the next section", () => {
  const c = clock();
  const timer = new TimerEngine(plan(
    {type:"countup",label:"Parte A · For Time",timeCapSeconds:480,rounds:null},
    {type:"countdown",label:"Parte B · Buscar 1RM",durationSeconds:300}
  ), {now:c.now});
  timer.start(); c.advance(215000);
  const partB = timer.finish();
  assert.equal(partB.state, "running");
  assert.equal(partB.completionReason, null);
  assert.equal(partB.blockIndex, 1);
  assert.equal(partB.blockLabel, "Parte B · Buscar 1RM");
  assert.equal(partB.phaseElapsedMs, 0);
  assert.equal(partB.totalElapsedMs, 215000);
  c.advance(300000);
  assert.equal(timer.tick().state, "completed");
  assert.equal(timer.snapshot().completionReason, "plan_completed");
});

test("finishing For Time while paused advances to the next section but stays paused", () => {
  const c = clock();
  const timer = new TimerEngine(plan(
    {type:"countup",label:"Parte A",timeCapSeconds:480,rounds:null},
    {type:"countdown",label:"Parte B",durationSeconds:300}
  ), {now:c.now});
  timer.start(); c.advance(60000); timer.pause();
  const partB = timer.finish();
  assert.equal(partB.state, "paused");
  assert.equal(partB.blockIndex, 1);
  assert.equal(partB.phaseElapsedMs, 0);
  c.advance(120000);
  assert.equal(timer.snapshot().state, "paused");
  assert.equal(timer.resume().state, "running");
});

test("timer-plan builder accepts a capped For Time segment before a later section", () => {
  const built = buildTimerPlan("Compound WOD", [
    {type:"countup",label:"Parte A",timeCapSeconds:480,rounds:null},
    {type:"countdown",label:"Parte B",durationSeconds:300}
  ]);
  assert.equal(built.blocks.length, 2);
});

test("timer-plan builder still requires an uncapped For Time block to be final", () => {
  assert.throws(() => buildTimerPlan("Invalid compound", [
    {type:"countup",label:"Parte A",timeCapSeconds:null,rounds:null},
    {type:"countdown",label:"Parte B",durationSeconds:300}
  ]), error => error.code === "UNCAPPED_COUNTUP_MUST_BE_FINAL");
});
