import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Mimi3DFrame, THREE_D_ACTIONS } from "../../surfaces/gui/src/components/Mimi3DSprite";
import { atlas, cuts, HEIGHT, WIDTH } from "../../surfaces/gui/src/components/TealMimiSprite";
import "./studio.css";

const groups = {
  Visitors: ["duckling", "bluebird", "mapleLeaf", "butterfly", "bubble", "starlight", "ball", "paperPlane"],
  Feelings: ["bored", "angry", "sad", "puzzled", "delight", "happy", "love"],
  Sleep: ["tired", "yawn", "sleep", "dream", "wake", "nap", "rise"],
  Gestures: ["idle", "thinking", "sniff", "wink", "tongue", "groom", "happyHop", "scratch"],
  Work: ["working", "alert", "done"],
};
const labels = {
  duckling: "Duckling", bluebird: "Bluebird", mapleLeaf: "Maple leaf", butterfly: "Butterfly",
  bubble: "Bubble", starlight: "Starlight", ball: "Ball", paperPlane: "Paper plane",
  bored: "Bored", angry: "Angry", sad: "Sad", puzzled: "Puzzled", delight: "Delighted",
  happy: "Happy", love: "Love", tired: "Tired", yawn: "Yawn", sleep: "Sleeping",
  dream: "Dreaming", wake: "Waking up", nap: "Napping", rise: "Gentle rise",
  idle: "Idle", thinking: "Thinking", sniff: "Sniff", wink: "Wink", tongue: "Tongue out",
  groom: "Grooming", happyHop: "Happy hops", scratch: "Scratch",
  working: "Working", alert: "Needs attention", done: "Task complete",
  follow: "Looking around", listen: "Head tilt", scamper: "Scamper",
};
const all = { solid: Object.values(groups).flat(), teal: Object.keys(cuts) };
const bedtime = ["tired", "yawn", "sleep", "wake"];
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const tealImage = `url(${atlas})`;
const tealDurations = Object.fromEntries(Object.entries(cuts).map(([name, poses]) =>
  [name, poses.reduce((sum, pose) => sum + pose.ms, 0) / 1000]));
function duration(style, name) {
  if (style === "teal") return tealDurations[name];
  return THREE_D_ACTIONS[name].duration * (name === "sleep" ? 2 : 1);
}

function TealFrame({ name, time, size }) {
  const poses = cuts[name];
  let ms = time * 1000;
  const { row, column, x, y } = poses.find(pose => (ms -= pose.ms) < 0) || poses.at(-1);
  return (
    <div data-style="teal" data-row={row} data-frame={column} style={{
      width: HEIGHT, height: HEIGHT, overflowY: "clip", display: "flex", justifyContent: "center",
      transform: `scale(${size / HEIGHT})`,
    }}>
      <div style={{ width: WIDTH, height: HEIGHT, transform: `translate(${x}px, ${y}px)`,
        backgroundImage: tealImage, backgroundSize: `${WIDTH * 8}px ${HEIGHT * 11}px`,
        backgroundPosition: `${-column * WIDTH}px ${-row * HEIGHT}px`, backgroundRepeat: "no-repeat" }} />
    </div>
  );
}

function Icon({ d }) {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d={d} /></svg>;
}

// A single visible-time clock drives both layers of each scene. Keeping it
// inside the stage lets a long custom queue stay untouched between shots.
function Stage({ run, style, size, name, status, still, repeat, onRepeat, onAdvance, replay, restart }) {
  const seconds = duration(style, name);
  const [time, setTime] = useState(0);
  const [paused, setPaused] = useState(false);
  const elapsed = useRef(0);
  const finish = useRef(onAdvance);
  finish.current = onAdvance;
  const running = !still && !paused;

  // Keep the controls focused and the sheets decoded on a repeated shot.
  useLayoutEffect(() => {
    elapsed.current = 0;
    setTime(0);
    setPaused(false);
  }, [run]);

  useEffect(() => {
    if (!running) return;
    let previous = null;
    let raf;
    function tick(stamp) {
      if (document.hidden) return;
      if (previous !== null) elapsed.current += (stamp - previous) / 1000;
      previous = stamp;
      if (elapsed.current >= seconds) {
        setTime(seconds);
        setPaused(true);
        finish.current();
        return;
      }
      setTime(elapsed.current);
      raf = requestAnimationFrame(tick);
    }
    function visibility() {
      cancelAnimationFrame(raf);
      previous = null;
      if (!document.hidden) raf = requestAnimationFrame(tick);
    }
    document.addEventListener("visibilitychange", visibility);
    visibility();
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [run, running, seconds]);

  function seek(t) {
    elapsed.current = t;
    setTime(t);
    setPaused(true);
  }
  const clock = `${time.toFixed(1)} / ${seconds.toFixed(1)} s`;
  const frameTime = name === "sleep" && time >= seconds / 2 ? time - seconds / 2 : time;
  return (
    <div className="stage" data-name={name}>
      <div className="caption">
        <strong aria-live="polite">{labels[name]}</strong>
        <span>{still ? "Still mode" : time === seconds ? "Finished" : status}</span>
      </div>
      <div className="artwork" aria-hidden="true">
        {style === "teal" ? <TealFrame name={name} time={time} size={size} />
          : <Mimi3DFrame action={name} time={frameTime} size={size} />}
      </div>
      <div className="seek">
        <input id="progress" type="range" min="0" max={Math.round(seconds * 1000)} step="1"
          aria-label="Animation position" aria-valuetext={clock} value={Math.round(time * 1000)}
          style={{ "--seen": `${100 * time / seconds}%` }}
          onChange={event => seek(Number(event.target.value) / 1000)}
          onKeyDown={event => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const step = event.shiftKey ? 0.5 : 1 / 16;
            seek(Math.max(0, Math.min(seconds, time + (event.key === "ArrowRight" ? step : -step))));
          }} />
        <span>{clock}</span>
      </div>
      <div className="transport">
        <button id="playback" className="primary" disabled={still} onClick={() => {
          if (time === seconds) return restart();
          setPaused(!paused);
        }}>
          <Icon d={running ? "M6 4v12M14 4v12" : "M6 4l9 6-9 6z"} />
          {running ? "Pause" : "Play"}
        </button>
        <button id="replay" disabled={still} onClick={replay}>
          <Icon d="M4 7a6.5 6.5 0 1 1 0 6M4 3v4h4" /> Replay
        </button>
        <label><input type="checkbox" checked={repeat} onChange={onRepeat} />Repeat</label>
      </div>
    </div>
  );
}

function shuffle(items) {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  if (result.every((item, i) => item.key === items[i].key)) result.push(result.shift());
  return result;
}

function Studio() {
  const [style, setStyle] = useState("solid");
  const [group, setGroup] = useState(null);
  const [play, setPlay] = useState({ items: all.solid, mode: "All", index: 0, id: 0 });
  const [queues, setQueues] = useState({ solid: [], teal: [] });
  const [large, setLarge] = useState(true);
  const [repeat, setRepeat] = useState(true);
  const [still, setStill] = useState(false);
  const [systemStill, setSystemStill] = useState(motion.matches);
  const nextId = useRef(0);
  const list = useRef(null);
  const reduced = still || systemStill;
  const name = play.items[play.index];
  const solid = style === "solid";
  const active = group ?? Object.keys(groups).find(key => groups[key].includes(name));
  const mix = queues[style];

  useEffect(() => {
    const update = event => setSystemStill(event.matches);
    motion.addEventListener("change", update);
    return () => motion.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    if (play.mode !== "My mix" || !list.current) return;
    const queue = list.current;
    const row = queue.children[play.index];
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < queue.scrollTop) queue.scrollTop = row.offsetTop;
    if (bottom > queue.scrollTop + queue.clientHeight) queue.scrollTop = bottom - queue.clientHeight;
  }, [play.mode, play.index]);

  function start(items, mode = "", index = 0) {
    setPlay({ items, mode, index, id: play.id + 1 });
    setGroup(null);
  }
  function advance() {
    const index = (play.index + 1) % play.items.length;
    if (index || repeat) setPlay({ ...play, index, id: play.id + 1 });
  }
  const entry = key => ({ key, id: ++nextId.current });
  function edit(items) {
    setQueues({ ...queues, [style]: items });
    // Finish the current shot without advancing in an obsolete order.
    if (play.mode === "My mix") setPlay({ ...play, items: [name], mode: "", index: 0 });
  }
  function move(from, to) {
    const result = mix.slice();
    result.splice(to, 0, ...result.splice(from, 1));
    edit(result);
  }
  const playMix = (index = 0) => start(mix.map(item => item.key), "My mix", index);
  const status = play.mode ? `${play.mode}, ${play.index + 1} / ${play.items.length}` : "";

  return (
    <main>
      <header>
        <h1>MimiWork</h1>
        <nav aria-label="Mimi style">
          <a href="./Classic.html" target="_blank" rel="noopener">
            Classic Mimi <Icon d="M5 15 15 5M5 5h10v10" />
          </a>
          {["teal", "solid"].map(key =>
            <button key={key} id={key} aria-pressed={key === style}
              onClick={() => { setStyle(key); start(all[key], "All"); }}>
              {key === "teal" ? "Teal Mimi" : "3D Mimi"}
            </button>)}
        </nav>
      </header>
      <section className="workspace">
        <div className="preview">
          <Stage run={play.id} style={style} size={large ? solid ? 240 : 192 : 110}
            name={name} status={status} still={reduced} repeat={repeat}
            onRepeat={() => setRepeat(!repeat)} replay={() => start([name])} restart={() => start(play.items, play.mode)} onAdvance={advance} />
          <div className="options">
            <div className="sizes" role="group" aria-label="Preview size">
              <button id="large" aria-pressed={large} onClick={() => setLarge(true)}>Large</button>
              <button id="actual" aria-pressed={!large} onClick={() => setLarge(false)}>App size</button>
            </div>
            <label>
              <input id="still" type="checkbox" checked={reduced} disabled={systemStill}
                onChange={event => setStill(event.target.checked)} />Still mode
            </label>
          </div>
        </div>
        <aside aria-label="Animations">
          {solid ? <div className="groups" role="group" aria-label="Animation groups">
            {Object.keys(groups).map(key =>
              <button key={key} aria-pressed={active === key} onClick={() => setGroup(key)}>{key}</button>)}
          </div> : <h2>Animations</h2>}
          <div className="list">
            {(solid ? groups[active] : all.teal).map(key => (
              <div className="choice" key={key}>
                <button className="scene" data-name={key} aria-pressed={key === name}
                  onClick={() => start([key])}>
                  {labels[key]}<span>{+duration(style, key).toFixed(1)} s</span>
                </button>
                <button className="add" data-add={key} aria-label={`Add ${labels[key]}`}
                  title="Add to my mix" onClick={() => edit([...mix, entry(key)])}>+</button>
              </div>
            ))}
          </div>
          <div className="actions">
            <button onClick={() => edit(all[style].map(entry))}>Select all</button>
            <button className="outline" id="all" disabled={reduced}
              onClick={() => start(all[style], "All")}>
              <Icon d="M5 4l8 6-8 6zM16 4v12" />Play all
            </button>
          </div>
        </aside>
      </section>
      <section className="mix" aria-labelledby="mix-title">
        <div className="mix-head">
          <h2 id="mix-title">My mix{mix.length > 0 && <span> ({mix.length})</span>}</h2>
          {mix.length ? <div className="tools">
            <button disabled={mix.every(item => item.key === mix[0].key)} onClick={() => edit(shuffle(mix))}>Shuffle</button>
            <button onClick={() => edit([])}>Clear</button>
            <button className="primary" disabled={reduced} onClick={() => playMix()}>Play mix</button>
          </div> : solid && <button className="outline" onClick={() => {
            edit(bedtime.map(entry));
            start(bedtime, "My mix");
          }}>Try bedtime</button>}
        </div>
        {!mix.length ? <p>Use + to add a move. Add it again to repeat it.</p> : (
          <ol ref={list} className="queue">
            {mix.map(({ key, id }, index) => (
              <li key={id} data-name={key} aria-current={play.mode === "My mix" && play.index === index ? "step" : undefined}>
                <span>{index + 1}</span>
                <button className="cue" onClick={() => playMix(index)}>{labels[key]}</button>
                <button aria-label={`Move ${labels[key]} earlier`} disabled={index === 0}
                  onClick={() => move(index, index - 1)}>↑</button>
                <button aria-label={`Move ${labels[key]} later`} disabled={index === mix.length - 1}
                  onClick={() => move(index, index + 1)}>↓</button>
                <button aria-label={`Remove ${labels[key]}`}
                  onClick={() => edit(mix.filter(item => item.id !== id))}>×</button>
              </li>
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<Studio />);
