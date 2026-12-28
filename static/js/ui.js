// 左侧滑块面板：可折叠主菜单 + 子分组 + 参数行
import { GROUPS, PARAM_DEFS, paramRange } from './params.js';

export class SliderUI {
  constructor(container, onParam) {
    this.container = container;
    this.onParam = onParam;
    this.inputs = {};    // id -> {range, val, row}
    this.countEls = {};  // groupId -> count span
    this._build();
  }

  _build() {
    const saved = this._menuState();
    for (const g of GROUPS) {
      const menu = document.createElement('div');
      menu.className = 'menu';
      menu.dataset.g = g.id;
      if (saved[g.id] === 'c') menu.classList.add('collapsed');
      const head = document.createElement('div');
      head.className = 'menu-head';
      head.innerHTML = `<span class="tri"></span>${g.name}<span class="count"></span>`;
      this.countEls[g.id] = head.querySelector('.count');
      const body = document.createElement('div');
      body.className = 'menu-body';
      menu.appendChild(head);
      menu.appendChild(body);

      const addRow = (p, parent) => {
        const range = paramRange(p);
        const row = document.createElement('div');
        row.className = 'row' + (p.type === 'switch' ? ' switch-row' : '');
        row.dataset.id = p.id;
        if (p.type === 'switch') {
          row.innerHTML = `<div class="head"><span class="name">${p.name}<span class="rst" title="重置">↺</span></span>
            <label class="switch"><input type="checkbox"><span class="knob"></span></label></div>`;
          const cb = row.querySelector('input');
          cb.addEventListener('change', () => this.onParam(p.id, cb.checked ? 1 : 0));
          this.inputs[p.id] = { row, range: cb, val: null, def: 0, type: 'switch' };
        } else {
          row.innerHTML = `<div class="head"><span class="name">${p.name}<span class="rst" title="双击名称或点此重置">↺</span></span>
            <input class="val"></div>
            <input type="range" min="${range.min}" max="${range.max}" step="1">`;
          const rng = row.querySelector('input[type=range]');
          const val = row.querySelector('.val');
          rng.addEventListener('input', () => {
            val.value = rng.value;
            val.classList.toggle('zero', +rng.value === 0);
            this.onParam(p.id, +rng.value);
          });
          val.addEventListener('change', () => {
            let v = parseInt(val.value, 10);
            if (isNaN(v)) v = 0;
            v = Math.max(range.min, Math.min(range.max, v));
            rng.value = v; val.value = v;
            val.classList.toggle('zero', v === 0);
            this.onParam(p.id, v);
          });
          const reset = () => { rng.value = 0; val.value = 0; val.classList.add('zero'); this.onParam(p.id, 0); };
          row.querySelector('.rst').addEventListener('click', reset);
          row.querySelector('.name').addEventListener('dblclick', reset);
          this.inputs[p.id] = { row, range: rng, val, def: 0, type: 'slider' };
        }
        parent.appendChild(row);
      };

      if (g.subs) {
        for (const s of g.subs) {
          const sub = document.createElement('div');
          sub.className = 'sub';
          sub.dataset.s = s.id;
          if (saved[g.id + '/' + s.id] === 'c') sub.classList.add('collapsed');
          const shead = document.createElement('div');
          shead.className = 'sub-head';
          shead.innerHTML = `<span class="tri"></span>${s.name}`;
          const sbody = document.createElement('div');
          sbody.className = 'sub-body';
          for (const p of s.params) addRow(p, sbody);
          sub.appendChild(shead); sub.appendChild(sbody);
          body.appendChild(sub);
          shead.addEventListener('click', () => {
            sub.classList.toggle('collapsed');
            this._saveMenu(g.id + '/' + s.id, sub.classList.contains('collapsed') ? 'c' : 'o');
          });
        }
      } else {
        for (const p of g.params) addRow(p, body);
      }
      head.addEventListener('click', e => {
        if (e.target.closest('button')) return;
        menu.classList.toggle('collapsed');
        this._saveMenu(g.id, menu.classList.contains('collapsed') ? 'c' : 'o');
      });
      this.container.appendChild(menu);
    }
  }

  _menuState() {
    try { return JSON.parse(localStorage.getItem('mx_menus') || '{}'); } catch { return {}; }
  }
  _saveMenu(k, v) {
    const st = this._menuState();
    st[k] = v;
    localStorage.setItem('mx_menus', JSON.stringify(st));
  }

  // 把某张脸的参数同步到控件
  setParams(prm) {
    prm = prm || {};
    for (const id in this.inputs) {
      const it = this.inputs[id];
      let v = +prm[id] || 0;
      if (it.type === 'switch') {
        it.range.checked = v > 0.5;
        continue;
      }
      // 钳制到控件量程，避免旧参数文件里的越界值导致滑块不动
      const rg = paramRange(PARAM_DEFS[id] || {});
      v = Math.max(rg.min, Math.min(rg.max, Math.round(v)));
      it.range.value = v;
      it.val.value = v;
      it.val.classList.toggle('zero', v === 0);
    }
  }

  // 展开含有非零参数的分组/子分组，让套用后的滑条直接可见
  revealNonZero(prm) {
    prm = prm || {};
    for (const id in this.inputs) {
      if (!prm[id]) continue;
      const row = this.inputs[id].row;
      const menu = row.closest('.menu');
      if (menu) menu.classList.remove('collapsed');
      const sub = row.closest('.sub');
      if (sub) sub.classList.remove('collapsed');
    }
  }

  // 各主菜单角标：非零参数数量
  updateCounts(prm) {
    const counts = {};
    for (const id in prm) {
      if (prm[id]) {
        const def = PARAM_DEFS[id];
        if (def) counts[def.group] = (counts[def.group] || 0) + 1;
      }
    }
    for (const gid in this.countEls) {
      const c = counts[gid] || 0;
      this.countEls[gid].textContent = c > 0 ? `已调 ${c} 项` : '';
    }
  }
}
