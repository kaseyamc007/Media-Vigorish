/**
 * Vigorish Media — Site-Wide Creative Liquid Distortion Engine
 *
 * Non-destructive optical liquid glass & fluid refraction system layered cleanly
 * over the entire website without altering existing layout, typography, or copy:
 *  1. Real-Time WebGL GLSL Fluid Ripple & Specular Refraction Wake (with 2D fallback)
 *  2. Optical SVG feTurbulence + feDisplacementMap warping on visual media hover & scroll bursts
 *  3. Liquid wave morph across SPA route transitions
 *  4. Full Dark / Light theme awareness, idle sleep, and prefers-reduced-motion compliance
 */
(function () {
  'use strict';

  if (window.__vmLiquidEngineInitialized) return;
  window.__vmLiquidEngineInitialized = true;

  const MAX_RIPPLES = 12;
  const reducedMotionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  const prefersReducedMotion = () => !!(reducedMotionQuery && reducedMotionQuery.matches);
  const isLightTheme = () => {
    const root = document.documentElement;
    return (
      root.getAttribute('data-theme') === 'light' ||
      root.classList.contains('theme-light')
    );
  };

  let canvas = null;
  let gl = null;
  let ctx2d = null;
  let program = null;
  let uniforms = {};
  let useWebGL = false;

  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = null;
  let isAnimating = false;
  let startTime = performance.now();
  let lastFrameTime = startTime;

  // Fluid impulse ring buffer: { x, y, birth, strength }
  const ripples = [];
  let lastCursorX = -9999;
  let lastCursorY = -9999;
  let cursorTrailTimer = 0;
  let smoothMouseX = 0.5;
  let smoothMouseY = 0.5;
  let mouseSpeed = 0;

  // Scroll momentum
  let lastScrollY = window.scrollY || window.pageYOffset || 0;
  let scrollEnergy = 0;

  // Optical SVG displacement state
  let mediaTurbulenceEl = null;
  let mediaDisplaceEl = null;
  let viewTurbulenceEl = null;
  let viewDisplaceEl = null;
  let activeMediaEl = null;
  let activeMediaOriginalFilter = '';
  let mediaEnergy = 0;
  let viewEnergy = 0;
  let activeViewEl = null;

  // =========================================================
  // 1. INJECT HIDDEN SVG LIQUID DISPLACEMENT FILTER REGISTRY
  // =========================================================
  function ensureSvgFilters() {
    if (document.getElementById('vmLiquidSvgDefs')) return;

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('id', 'vmLiquidSvgDefs');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText =
      'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;';

    svg.innerHTML = `
      <defs>
        <filter id="vm-liquid-media-filter" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">
          <feTurbulence id="vmMediaTurbulence" type="fractalNoise" baseFrequency="0.012 0.018" numOctaves="2" seed="7" result="noise" />
          <feDisplacementMap id="vmMediaDisplace" in="SourceGraphic" in2="noise" scale="0" xChannelSelector="R" yChannelSelector="G" />
        </filter>
        <filter id="vm-liquid-view-filter" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB">
          <feTurbulence id="vmViewTurbulence" type="fractalNoise" baseFrequency="0.008 0.014" numOctaves="2" seed="11" result="noise" />
          <feDisplacementMap id="vmViewDisplace" in="SourceGraphic" in2="noise" scale="0" xChannelSelector="R" yChannelSelector="B" />
        </filter>
      </defs>
    `;

    document.body.appendChild(svg);
    mediaTurbulenceEl = document.getElementById('vmMediaTurbulence');
    mediaDisplaceEl = document.getElementById('vmMediaDisplace');
    viewTurbulenceEl = document.getElementById('vmViewTurbulence');
    viewDisplaceEl = document.getElementById('vmViewDisplace');
  }

  // =========================================================
  // 2. FULL-VIEWPORT WEBGL FLUID REFRACTION CANVAS
  // =========================================================
  function ensureCanvas() {
    canvas = document.getElementById('vmLiquidCanvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'vmLiquidCanvas';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.cssText =
        'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:9990;display:block;';
      document.body.appendChild(canvas);
    }

    initRenderer();
    resizeCanvas();
  }

  function compileShader(context, type, source) {
    const shader = context.createShader(type);
    if (!shader) return null;
    context.shaderSource(shader, source);
    context.compileShader(shader);
    if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) {
      context.deleteShader(shader);
      return null;
    }
    return shader;
  }

  function initRenderer() {
    if (!canvas) return;
    try {
      gl =
        canvas.getContext('webgl', {
          alpha: true,
          antialias: false,
          depth: false,
          stencil: false,
          premultipliedAlpha: true,
          powerPreference: 'high-performance'
        }) ||
        canvas.getContext('experimental-webgl', { alpha: true });

      if (gl) {
        const vertSrc = `
          attribute vec2 a_pos;
          varying vec2 v_uv;
          void main() {
            v_uv = a_pos * 0.5 + 0.5;
            gl_Position = vec4(a_pos, 0.0, 1.0);
          }
        `;

        const fragSrc = `
          precision mediump float;
          varying vec2 v_uv;
          uniform vec2 u_res;
          uniform float u_time;
          uniform float u_isLight;
          uniform float u_scrollVel;
          uniform vec2 u_mouse;
          uniform float u_mouseSpeed;
          uniform vec4 u_ripples[${MAX_RIPPLES}];

          // Smooth procedural wave height field for liquid surface normals
          float waveHeight(vec2 uv, float aspect) {
            float h = 0.0;
            vec2 p = vec2(uv.x * aspect, uv.y);

            // Subtle viscous scroll shear ripple across viewport
            if (u_scrollVel > 0.005) {
              float sWave = sin(uv.y * 24.0 - u_time * 9.0 + sin(uv.x * 7.0) * 1.4);
              h += sWave * u_scrollVel * 0.018;
            }

            // Gentle cursor liquid lens wake
            if (u_mouseSpeed > 0.005) {
              vec2 mp = vec2(u_mouse.x * aspect, u_mouse.y);
              float md = length(p - mp);
              float wake = exp(-md * 9.5) * sin(md * 42.0 - u_time * 7.5);
              h += wake * u_mouseSpeed * 0.045;
            }

            // Propagating circular fluid impulses (clicks, cursor trails, transitions)
            for (int i = 0; i < ${MAX_RIPPLES}; i++) {
              vec4 r = u_ripples[i];
              float strength = r.w;
              if (strength > 0.001) {
                float age = r.z;
                vec2 rp = vec2(r.x * aspect, r.y);
                float d = length(p - rp);
                float radius = age * 0.52;
                float band = exp(-pow((d - radius) * 11.0, 2.0));
                float ring = sin((d - radius) * 58.0) * band;
                float decay = exp(-age * 1.85);
                h += ring * strength * decay * 0.042;
              }
            }
            return h;
          }

          void main() {
            float aspect = max(0.5, u_res.x / max(1.0, u_res.y));
            vec2 eps = vec2(1.5 / max(1.0, u_res.x), 1.5 / max(1.0, u_res.y));

            float hC = waveHeight(v_uv, aspect);
            float hX = waveHeight(v_uv + vec2(eps.x, 0.0), aspect);
            float hY = waveHeight(v_uv + vec2(0.0, eps.y), aspect);

            vec2 grad = vec2(hX - hC, hY - hC) * 42.0;
            float slope = length(grad);

            if (slope < 0.004) {
              gl_FragColor = vec4(0.0);
              return;
            }

            // Directional studio key-light specular reflection on liquid surface
            vec3 normal = normalize(vec3(-grad.x, -grad.y, 1.0));
            vec3 lightDir = normalize(vec3(-0.35, 0.55, 0.76));
            vec3 viewDir = vec3(0.0, 0.0, 1.0);
            vec3 halfVec = normalize(lightDir + viewDir);

            float spec = pow(max(dot(normal, halfVec), 0.0), 22.0);
            float fresnel = clamp(slope * 1.45, 0.0, 1.0);

            // Chromatic refraction tint matching Vigorish Blue & Apple Cyan
            vec3 cyanTint = vec3(0.161, 0.592, 1.0);   // #2997ff
            vec3 deepTint = vec3(0.020, 0.184, 0.333); // #052F55
            vec3 aquaGlint = vec3(0.45, 0.85, 1.0);

            float chromaShift = clamp(grad.x * 0.65 + 0.5, 0.0, 1.0);
            vec3 baseColor = mix(deepTint, cyanTint, chromaShift);
            vec3 specularColor = mix(aquaGlint, vec3(1.0), 0.65);

            vec3 finalColor = mix(baseColor, specularColor, clamp(spec * 1.3, 0.0, 1.0));

            // Adapt alpha cleanly between Dark Mode and Light Mode
            float alpha = u_isLight > 0.5
              ? clamp(fresnel * 0.16 + spec * 0.24, 0.0, 0.28)
              : clamp(fresnel * 0.22 + spec * 0.34, 0.0, 0.38);

            gl_FragColor = vec4(finalColor * alpha, alpha);
          }
        `;

        const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);

        if (vs && fs) {
          program = gl.createProgram();
          gl.attachShader(program, vs);
          gl.attachShader(program, fs);
          gl.linkProgram(program);

          if (gl.getProgramParameter(program, gl.LINK_STATUS)) {
            gl.useProgram(program);
            const buffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferData(
              gl.ARRAY_BUFFER,
              new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
              gl.STATIC_DRAW
            );
            const posLoc = gl.getAttribLocation(program, 'a_pos');
            gl.enableVertexAttribArray(posLoc);
            gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

            uniforms = {
              res: gl.getUniformLocation(program, 'u_res'),
              time: gl.getUniformLocation(program, 'u_time'),
              isLight: gl.getUniformLocation(program, 'u_isLight'),
              scrollVel: gl.getUniformLocation(program, 'u_scrollVel'),
              mouse: gl.getUniformLocation(program, 'u_mouse'),
              mouseSpeed: gl.getUniformLocation(program, 'u_mouseSpeed'),
              ripples: gl.getUniformLocation(program, 'u_ripples')
            };

            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            useWebGL = true;
            return;
          }
        }
      }
    } catch (_) {
      useWebGL = false;
    }

    // Graceful 2D Canvas fallback if WebGL is unavailable
    gl = null;
    useWebGL = false;
    ctx2d = canvas.getContext('2d', { alpha: true });
  }

  function resizeCanvas() {
    if (!canvas) return;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5); // Cap DPR for crisp 60fps shader fill
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    if (useWebGL && gl) {
      gl.viewport(0, 0, canvas.width, canvas.height);
    } else if (ctx2d) {
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  // =========================================================
  // 3. IMPULSE & OPTICAL DISPLACEMENT TRIGGERS
  // =========================================================
  function spawnRipple(clientX, clientY, strength) {
    if (prefersReducedMotion()) return;
    const now = performance.now();
    const nx = Math.max(0, Math.min(1, clientX / Math.max(1, window.innerWidth)));
    const ny = Math.max(0, Math.min(1, 1 - clientY / Math.max(1, window.innerHeight)));

    if (ripples.length >= MAX_RIPPLES) {
      ripples.shift();
    }
    ripples.push({
      x: nx,
      y: ny,
      birth: now,
      strength: strength || 0.75
    });
    wakeLoop();
  }

  function restoreActiveMediaFilter() {
    if (activeMediaEl) {
      activeMediaEl.style.filter = activeMediaOriginalFilter;
      activeMediaEl = null;
      activeMediaOriginalFilter = '';
    }
  }

  function triggerMediaLiquid(el, initialEnergy) {
    if (!el || prefersReducedMotion()) return;
    if (activeMediaEl && activeMediaEl !== el) {
      restoreActiveMediaFilter();
    }
    if (activeMediaEl !== el) {
      activeMediaOriginalFilter = el.style.filter || '';
      activeMediaEl = el;
    }
    mediaEnergy = Math.max(mediaEnergy, initialEnergy || 1.0);
    wakeLoop();
  }

  function restoreActiveViewFilter() {
    if (activeViewEl) {
      activeViewEl.style.filter = '';
      activeViewEl = null;
    }
  }

  function triggerViewLiquidTransition() {
    if (prefersReducedMotion()) return;
    const now = performance.now();
    spawnRipple(window.innerWidth * 0.5, window.innerHeight * 0.42, 1.35);

    const view =
      document.querySelector('.view-page.page-entering') ||
      document.querySelector('.view-page.active') ||
      document.getElementById('appContent');
    if (view) {
      if (activeViewEl && activeViewEl !== view) {
        restoreActiveViewFilter();
      }
      activeViewEl = view;
      viewEnergy = 1.0;
    }
    lastFrameTime = now;
    wakeLoop();
  }

  // =========================================================
  // 4. ANIMATION LOOP (WITH AUTOMATIC IDLE SLEEP)
  // =========================================================
  function renderFrame(now) {
    if (prefersReducedMotion() || document.hidden) {
      stopLoop();
      return;
    }

    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
    lastFrameTime = now;
    const elapsed = (now - startTime) / 1000;

    // Prune expired ripples (> 2.2 seconds)
    for (let i = ripples.length - 1; i >= 0; i--) {
      if ((now - ripples[i].birth) / 1000 > 2.2) {
        ripples.splice(i, 1);
      }
    }

    // Decay transient energies smoothly
    mouseSpeed *= Math.pow(0.05, dt);
    if (mouseSpeed < 0.004) mouseSpeed = 0;

    scrollEnergy *= Math.pow(0.04, dt);
    if (scrollEnergy < 0.004) scrollEnergy = 0;

    // Update SVG Media Liquid Filter
    if (mediaEnergy > 0.02 && activeMediaEl && mediaDisplaceEl && mediaTurbulenceEl) {
      const scale = mediaEnergy * 14.5;
      const fx = 0.011 + Math.sin(elapsed * 3.4) * 0.004;
      const fy = 0.016 + Math.cos(elapsed * 2.9) * 0.005;
      mediaTurbulenceEl.setAttribute('baseFrequency', `${fx.toFixed(4)} ${fy.toFixed(4)}`);
      mediaDisplaceEl.setAttribute('scale', scale.toFixed(2));

      const targetFilter = 'url(#vm-liquid-media-filter)';
      if (activeMediaEl.style.filter !== targetFilter) {
        activeMediaEl.style.filter = targetFilter;
      }

      mediaEnergy *= Math.pow(0.09, dt);
      if (mediaEnergy <= 0.02) {
        mediaEnergy = 0;
        mediaDisplaceEl.setAttribute('scale', '0');
        restoreActiveMediaFilter();
      }
    } else if (mediaEnergy > 0) {
      mediaEnergy = 0;
      restoreActiveMediaFilter();
    }

    // Update SVG View Transition Liquid Morph
    if (viewEnergy > 0.02 && activeViewEl && viewDisplaceEl && viewTurbulenceEl) {
      const scale = Math.sin(viewEnergy * Math.PI) * 16.0 + viewEnergy * 5.0;
      const fx = 0.007 + (1 - viewEnergy) * 0.006;
      const fy = 0.013 + Math.sin(elapsed * 5.0) * 0.004;
      viewTurbulenceEl.setAttribute('baseFrequency', `${fx.toFixed(4)} ${fy.toFixed(4)}`);
      viewDisplaceEl.setAttribute('scale', scale.toFixed(2));

      if (activeViewEl.style.filter !== 'url(#vm-liquid-view-filter)') {
        activeViewEl.style.filter = 'url(#vm-liquid-view-filter)';
      }

      viewEnergy = Math.max(0, viewEnergy - dt * 2.35);
      if (viewEnergy <= 0.02) {
        viewEnergy = 0;
        viewDisplaceEl.setAttribute('scale', '0');
        restoreActiveViewFilter();
      }
    } else if (viewEnergy > 0) {
      viewEnergy = 0;
      restoreActiveViewFilter();
    }

    // Render WebGL or 2D Canvas Caustics
    if (useWebGL && gl && program) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.uniform2f(uniforms.res, canvas.width, canvas.height);
      gl.uniform1f(uniforms.time, elapsed);
      gl.uniform1f(uniforms.isLight, isLightTheme() ? 1.0 : 0.0);
      gl.uniform1f(uniforms.scrollVel, scrollEnergy);
      gl.uniform2f(uniforms.mouse, smoothMouseX, smoothMouseY);
      gl.uniform1f(uniforms.mouseSpeed, mouseSpeed);

      const rippleData = new Float32Array(MAX_RIPPLES * 4);
      for (let i = 0; i < ripples.length && i < MAX_RIPPLES; i++) {
        const r = ripples[i];
        rippleData[i * 4] = r.x;
        rippleData[i * 4 + 1] = r.y;
        rippleData[i * 4 + 2] = (now - r.birth) / 1000;
        rippleData[i * 4 + 3] = r.strength;
      }
      gl.uniform4fv(uniforms.ripples, rippleData);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else if (ctx2d) {
      ctx2d.clearRect(0, 0, width, height);
      const light = isLightTheme();
      for (let i = 0; i < ripples.length; i++) {
        const r = ripples[i];
        const age = (now - r.birth) / 1000;
        const radius = age * Math.max(width, height) * 0.42;
        const alpha = Math.exp(-age * 2.1) * r.strength * (light ? 0.14 : 0.22);
        if (alpha < 0.005) continue;

        const cx = r.x * width;
        const cy = (1 - r.y) * height;
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx2d.strokeStyle = light
          ? `rgba(0, 113, 227, ${alpha.toFixed(3)})`
          : `rgba(41, 151, 255, ${alpha.toFixed(3)})`;
        ctx2d.lineWidth = 1.6;
        ctx2d.stroke();
      }
    }

    // Sleep cleanly when all fluid motion has dissipated
    const hasActivity =
      ripples.length > 0 ||
      mouseSpeed > 0.004 ||
      scrollEnergy > 0.004 ||
      mediaEnergy > 0.02 ||
      viewEnergy > 0.02;

    if (hasActivity) {
      rafId = requestAnimationFrame(renderFrame);
    } else {
      if (useWebGL && gl) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else if (ctx2d) {
        ctx2d.clearRect(0, 0, width, height);
      }
      isAnimating = false;
      rafId = null;
    }
  }

  function wakeLoop() {
    if (prefersReducedMotion() || document.hidden) return;
    if (!isAnimating) {
      isAnimating = true;
      lastFrameTime = performance.now();
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function stopLoop() {
    isAnimating = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    restoreActiveMediaFilter();
    restoreActiveViewFilter();
    if (useWebGL && gl) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (ctx2d) {
      ctx2d.clearRect(0, 0, width, height);
    }
  }

  // =========================================================
  // 5. EVENT BINDINGS & NON-DESTRUCTIVE ROUTING HOOK
  // =========================================================
  function isEligibleLiquidMedia(target) {
    if (!target || target.tagName !== 'IMG') return false;
    // Exclude brand logos, tiny icons, nav bar, overlays, and live chat UI
    if (
      target.closest(
        '.apple-nav, .apple-footer, #brandRevealOverlay, #aiSupportWidget, #aiSupportLauncher, .mobile-quick-dock'
      )
    ) {
      return false;
    }
    const rect = target.getBoundingClientRect();
    return rect.width >= 96 && rect.height >= 72;
  }

  function bindEvents() {
    // Cursor liquid wake + periodic trail micro-ripples
    window.addEventListener(
      'pointermove',
      (e) => {
        if (prefersReducedMotion() || e.pointerType === 'touch') return;
        const dx = lastCursorX > -1000 ? e.clientX - lastCursorX : 0;
        const dy = lastCursorY > -1000 ? e.clientY - lastCursorY : 0;
        const dist = Math.hypot(dx, dy);

        lastCursorX = e.clientX;
        lastCursorY = e.clientY;
        smoothMouseX = Math.max(0, Math.min(1, e.clientX / Math.max(1, window.innerWidth)));
        smoothMouseY = Math.max(0, Math.min(1, 1 - e.clientY / Math.max(1, window.innerHeight)));

        if (dist > 2) {
          mouseSpeed = Math.min(1.0, mouseSpeed + dist * 0.012);
          const now = performance.now();
          if (dist > 14 && now - cursorTrailTimer > 95) {
            cursorTrailTimer = now;
            spawnRipple(e.clientX, e.clientY, Math.min(0.55, 0.22 + dist * 0.006));
          } else {
            wakeLoop();
          }
        }
      },
      { passive: true }
    );

    // Click / tap liquid shockwave anywhere on the website
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (prefersReducedMotion()) return;
        spawnRipple(e.clientX, e.clientY, 0.92);
      },
      { passive: true }
    );

    // Interactive liquid image distortion on hover across all sections
    document.addEventListener(
      'pointerover',
      (e) => {
        if (prefersReducedMotion()) return;
        const img = e.target && e.target.closest ? e.target.closest('img') : null;
        if (isEligibleLiquidMedia(img)) {
          triggerMediaLiquid(img, 0.95);
        }
      },
      { passive: true }
    );

    // Scroll momentum fluid shear
    window.addEventListener(
      'scroll',
      () => {
        if (prefersReducedMotion()) return;
        const currentY = window.scrollY || window.pageYOffset || 0;
        const delta = Math.abs(currentY - lastScrollY);
        lastScrollY = currentY;
        if (delta > 3) {
          scrollEnergy = Math.min(1.0, scrollEnergy + delta * 0.011);
          wakeLoop();
        }
      },
      { passive: true }
    );

    // Resize debounce
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeCanvas, 140);
    });

    // Pause when hidden
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopLoop();
      } else {
        lastScrollY = window.scrollY || window.pageYOffset || 0;
      }
    });

    // Reduced motion listener
    if (reducedMotionQuery && reducedMotionQuery.addEventListener) {
      reducedMotionQuery.addEventListener('change', () => {
        if (prefersReducedMotion()) {
          stopLoop();
          if (canvas) canvas.style.display = 'none';
        } else if (canvas) {
          canvas.style.display = 'block';
        }
      });
    }
  }

  function init() {
    ensureSvgFilters();
    ensureCanvas();
    bindEvents();

    if (prefersReducedMotion() && canvas) {
      canvas.style.display = 'none';
    }
  }

  window.vmLiquidTriggerTransition = triggerViewLiquidTransition;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
