window.__ModuleLoader__.load({
  id: 'dsh-compack-carp',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 侧栏图标：一条简笔小鱼。 */
    function JiyuGlyph(props) {
      const size = Number(props?.size) || 18
      const active = props?.active === true
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.78 },
      },
        h('path', {
          d: 'M2.5 12c3.2-4 7-6 11-6 3 0 5.6 1.3 7.5 3.6-1.9 2.3-4.5 3.6-7.5 3.6-4 0-7.8-2-11-6',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 16.4, cy: 10.6, r: 0.95, fill: 'currentColor' }),
        h('path', { d: 'M6.6 12.2c1.2 1.7 2.6 3.1 4.2 4.1-1.9.5-3.6.3-5.1-.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
      )
    }

    /** 调参页：宿主半的两条路由在 view.js，这里只嵌入同一个页面。 */
    function JiyuTunerView() {
      return h('div', {
        style: {
          position: 'relative',
          width: '100%',
          height: '100%',
          minHeight: 0,
          overflow: 'hidden',
          background: '#07080d',
        },
      },
      h('iframe', {
        title: 'dsh-compack-carp 调参',
        src: '/dsh-compack-carp/settings.html',
        style: {
          display: 'block',
          width: '100%',
          height: '100%',
          border: 0,
          background: '#07080d',
        },
      }))
    }

    const PANEL_ID = 'jiyu-tuner'

    return {
      inject: ['slots'],
      apply(ctx) {
        // 侧栏一格（图标）。2026-12-10（主人定，照溯的做法）：从会话标签栏挪到侧栏，
        // 和溯的 dsh-jiyu-tuner 同一位置；两边的 id/label 保持能对上。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 22,
          label: 'dsh-compack-carp',
        }, JiyuGlyph))
        // 点图标后主区显示的内容：槽名 main，key 与上面的 id 相同。
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, JiyuTunerView))
      },
    }
  },
})
