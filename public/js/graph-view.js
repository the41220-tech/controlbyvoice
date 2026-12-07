// Force-directed HTML5 Canvas Knowledge Graph for [[WikiLinks]]

const GROUP_COLORS = {
  core:       '#1C222B',
  project:    '#11697A',
  command:    '#DE411B',
  person:     '#A96214',
  delegation: '#C47A18',
  meeting:    '#2C4E7E',
  reflection: '#346848',
  memo:       '#6B5E52',
  raw:        '#968F85',
  stub:       '#B8B2A8',
};

export class WikiGraphRenderer {
  constructor(canvas, onNodeSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onNodeSelect = onNodeSelect;
    this.nodes = [];
    this.edges = [];
    this.animId = null;
    this.dragNode = null;
    this.hoverNode = null;
    this._bindEvents();
  }

  setData({ nodes = [], edges = [] }) {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(480, rect.width || 800);
    const h = Math.max(380, rect.height || 520);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.w = w;
    this.h = h;

    this.nodes = nodes.map((n, idx) => {
      const angle = (idx / Math.max(1, nodes.length)) * Math.PI * 2;
      const radius = n.group === 'core' ? 30 : Math.min(w, h) * 0.28;
      return {
        ...n,
        x: w / 2 + Math.cos(angle) * radius + (Math.random() - 0.5) * 30,
        y: h / 2 + Math.sin(angle) * radius + (Math.random() - 0.5) * 30,
        vx: 0,
        vy: 0,
        r: n.group === 'core' ? 10 : n.group === 'project' || n.group === 'person' ? 8 : 6,
      };
    });

    const map = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = edges
      .map((e) => ({ source: map.get(e.source), target: map.get(e.target) }))
      .filter((e) => e.source && e.target);

    this.start();
  }

  start(maxTicks = 240) {
    this.stop();
    let ticks = 0;
    const step = () => {
      if (!this.canvas.offsetParent) {
        this.animId = null;
        return;
      }
      if (ticks < maxTicks || this.dragNode) {
        this._simulate();
        ticks++;
        this._draw();
        this.animId = requestAnimationFrame(step);
      } else {
        this._draw();
        this.animId = null;
      }
    };
    step();
  }

  stop() {
    if (this.animId !== null) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
  }

  _simulate() {
    const cx = this.w / 2;
    const cy = this.h / 2;

    for (let i = 0; i < this.nodes.length; i++) {
      const a = this.nodes[i];
      a.vx += (cx - a.x) * 0.0025;
      a.vy += (cy - a.y) * 0.0025;

      for (let j = i + 1; j < this.nodes.length; j++) {
        const b = this.nodes[j];
        const dx = b.x - a.x || 0.1;
        const dy = b.y - a.y || 0.1;
        const distSq = dx * dx + dy * dy;
        if (distSq < 16000) {
          const f = 520 / Math.max(60, distSq);
          a.vx -= dx * f;
          a.vy -= dy * f;
          b.vx += dx * f;
          b.vy += dy * f;
        }
      }
    }

    for (const e of this.edges) {
      const dx = e.target.x - e.source.x;
      const dy = e.target.y - e.source.y;
      const dist = Math.hypot(dx, dy) || 1;
      const delta = (dist - 105) * 0.014;
      const fx = (dx / dist) * delta;
      const fy = (dy / dist) * delta;
      e.source.vx += fx;
      e.source.vy += fy;
      e.target.vx -= fx;
      e.target.vy -= fy;
    }

    for (const n of this.nodes) {
      if (n === this.dragNode) continue;
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x = Math.max(36, Math.min(this.w - 36, n.x + n.vx));
      n.y = Math.max(36, Math.min(this.h - 36, n.y + n.vy));
    }
  }

  _draw() {
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    const isNight = document.documentElement.getAttribute('data-theme') === 'night';
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, this.w, this.h);

    ctx.strokeStyle = isNight ? 'rgba(180, 185, 195, 0.22)' : 'rgba(60, 65, 75, 0.18)';
    ctx.lineWidth = 1.1;
    for (const e of this.edges) {
      ctx.beginPath();
      ctx.moveTo(e.source.x, e.source.y);
      ctx.lineTo(e.target.x, e.target.y);
      ctx.stroke();
    }

    ctx.font = '600 11.5px "Pretendard Variable", "Noto Sans KR", sans-serif';
    for (const n of this.nodes) {
      ctx.beginPath();
      ctx.fillStyle = GROUP_COLORS[n.group] || GROUP_COLORS.memo;
      ctx.arc(n.x, n.y, n === this.hoverNode ? n.r + 2.5 : n.r, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = isNight ? '#EAE6DD' : '#1C222B';
      ctx.fillText(n.label.slice(0, 22), n.x + n.r + 5, n.y + 4);
    }
    ctx.restore();
  }

  _nodeAt(offsetX, offsetY) {
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      if (Math.hypot(n.x - offsetX, n.y - offsetY) <= n.r + 8) return n;
    }
    return null;
  }

  _pointerPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? this.w / rect.width : 1;
    const scaleY = rect.height > 0 ? this.h / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }

  _bindEvents() {
    let moved = false;
    this.canvas.addEventListener('pointerdown', (e) => {
      moved = false;
      const pos = this._pointerPos(e);
      const n = this._nodeAt(pos.x, pos.y);
      if (n) {
        this.dragNode = n;
        if (this.animId === null) this.start(120);
      }
    });
    this.canvas.addEventListener('pointermove', (e) => {
      const pos = this._pointerPos(e);
      const prevHover = this.hoverNode;
      this.hoverNode = this._nodeAt(pos.x, pos.y);
      if (this.dragNode) {
        moved = true;
        this.dragNode.x = Math.max(36, Math.min(this.w - 36, pos.x));
        this.dragNode.y = Math.max(36, Math.min(this.h - 36, pos.y));
        if (this.animId === null) this.start(120);
      } else if (this.hoverNode !== prevHover && this.animId === null) {
        this._draw();
      }
    });
    window.addEventListener('pointerup', () => {
      if (this.dragNode && !moved && this.dragNode.path) {
        this.onNodeSelect?.(this.dragNode);
      }
      this.dragNode = null;
    });
  }
}
