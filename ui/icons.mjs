const shapes = {
 science:'M8 3h8M10 3v6l-6 9a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3l-6-9V3M7 14h10M10 17h.1M14 18h.1',
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
 folder:'M2.5 6q0-2 2-2H10l2 2h7q2 0 2 2v10q0 2-2 2h-15q-2 0-2-2ZM3 9h18',
 molecule:'M3 7l6-4 6 4v7l-6 4-6-4zM15 7l4-3M15 14l4 3M22 3a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 1 1 3.4 0M22 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 8v5',
 flow:'M3 4h7v6H3zM14 14h7v6h-7zM6.5 10v5a2 2 0 0 0 2 2H14M14 7h7M17.5 3.5v7',
 chart:'M3 3v18h18M6 16l4-5 4 2 6-8',
 clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2',
 settings:'M3 6h9m5 0h4M3 12h3m5 0h10M3 18h9m5 0h4M17 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M11 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M17 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
 next:'M9 6l6 6-6 6',down:'M6 9l6 6 6-6',up:'M6 15l6-6 6 6',
 open:'M3 18V6a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2M3 19l3-9h16l-3 9z',
 save:'M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-8h10v8',
 import:'M12 3v12M7 10l5 5 5-5M4 15v5h16v-5',
 rotate:'M18 8c3 1 4 3 4 5s-4 5-10 5S2 16 2 13c0-2 2-4 5-5M5 5l3 3-3 4M12 2c-4 0-5 20 0 20s4-20 0-20',
 cursor:'M4 3l16 9-7 1-3 7zM13 13l6 7',
 measure:'M2 16L16 2l6 6L8 22zM6 12l3 3M10 8l2 2M14 4l3 3',
 pencil:'M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4',
 fit:'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
 undo:'M9 5l-6 6 6 6M4 11h11q6 0 6 7',redo:'M15 5l6 6-6 6M20 11H9q-6 0-6 7',
 add:'M12 4v16M4 12h16',copy:'M9 8h12v13H9zM5 16H3V3h12v2',
 trash:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
 spark:'M11 3c0 6-2 9-8 9 6 1 8 3 8 9 1-6 3-8 9-9-6 0-8-3-9-9M19 2v5m-2.5-2.5h5',
 check:'M5 12l5 5L20 6',shield:'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6'
}
export function icon(key){return '<svg viewBox="0 0 24 24" aria-hidden="true" class="orb-icon"><path d="'+shapes[key]+'"/></svg>'}
export function icons(parent=document){for (const e of parent.querySelectorAll('[data-icon]')){if(!e.querySelector('.orb-icon'))e.insertAdjacentHTML('afterbegin',icon(e.dataset.icon));if(e.title&&!e.textContent)e.setAttribute('aria-label',e.title)}}
