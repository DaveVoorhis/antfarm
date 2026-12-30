import * as THREE from './vendor/three.module.js';

/**
 * HDR multisampled macro camera render pipeline with:
 * - Zoom-adaptive macro Depth-of-Field (12-tap Vogel disc with depth-bleed guard)
 * - Subtle HDR specular micro-bloom / halation on glossy chitin, eyes, honey & glass
 * - Corner-only subtle chromatic aberration (zero across central 70%)
 * - Light-adaptive CMOS sensor micro-grain & subtle optical vignette
 * - Single-pass ACES Filmic tone mapping + sRGB output
 */
export class MacroCameraPipeline {
  constructor(renderer, options = {}) {
    this.renderer = renderer;
    this.enabled = false;
    this.target = null;
    this._quadScene = new THREE.Scene();
    this._quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const caps = renderer.capabilities;
    const isWebGL2 = Boolean(caps.isWebGL2);
    const hasHalfFloat =
      renderer.extensions.has('EXT_color_buffer_half_float') ||
      renderer.extensions.has('EXT_color_buffer_float');

    if (!isWebGL2) {
      this._initMaterial(null);
      return;
    }

    const size = new THREE.Vector2();
    renderer.getDrawingBufferSize(size);
    const w = Math.max(2, Math.floor(size.x || 960));
    const h = Math.max(2, Math.floor(size.y || 630));

    this._useHalfFloat = hasHalfFloat;
    this._samples = Number.isFinite(options.samples)
      ? Math.max(0, Math.min(4, Math.round(options.samples)))
      : 4;
    this._createTarget(w, h);
    this._initMaterial(this.target.depthTexture);
    this.enabled = true;
  }

  _createTarget(w, h) {
    const depthTex = new THREE.DepthTexture(w, h);
    depthTex.format = THREE.DepthFormat;
    depthTex.type = THREE.UnsignedIntType;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;

    this.target = new THREE.WebGLRenderTarget(w, h, {
      type: this._useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
      samples: this._samples,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: depthTex,
      resolveDepthBuffer: this._samples > 0,
    });
  }

  _initMaterial(depthTex) {
    this._material = new THREE.ShaderMaterial({
      toneMapped: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tColor: { value: this.target ? this.target.texture : null },
        tDepth: { value: depthTex },
        uResolution: { value: new THREE.Vector2(960, 630) },
        uNear: { value: 5.0 },
        uFar: { value: 1800.0 },
        uFocusDist: { value: 450.0 },
        uZoom: { value: 1.0 },
        uGrainAmount: { value: 0.006 },
        uTime: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4( position.xy, 0.0, 1.0 );
        }
      `,
      fragmentShader: /* glsl */ `
        #include <packing>

        uniform sampler2D tColor;
        uniform sampler2D tDepth;
        uniform vec2 uResolution;
        uniform float uNear;
        uniform float uFar;
        uniform float uFocusDist;
        uniform float uZoom;
        uniform float uGrainAmount;
        uniform float uTime;

        varying vec2 vUv;

        float linearizeDepth( float fragCoordZ ) {
          float viewZ = perspectiveDepthToViewZ( fragCoordZ, uNear, uFar );
          return -viewZ;
        }

        float computeCoC( float dist, float deadZone ) {
          float diff = abs( dist - uFocusDist );
          return clamp( ( diff - deadZone ) / ( deadZone * 1.45 + 1.0 ), 0.0, 1.0 );
        }

        float hash12( vec2 p ) {
          vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
          p3 += dot( p3, p3.yzx + 33.33 );
          return fract( ( p3.x + p3.y ) * p3.z );
        }

        void main() {
          vec2 texel = 1.0 / max( uResolution, vec2( 1.0 ) );

          // Dead zone keeps cavity ants razor-sharp while softening sky backdrop & extreme edges
          float zoomT = smoothstep( 1.5, 5.5, uZoom );
          float deadZone = mix( 18.0, 5.8, zoomT );
          float maxBlurPx = mix( 0.0, 3.0, smoothstep( 1.8, 6.0, uZoom ) );

          vec3 col;
          if ( maxBlurPx > 0.05 ) {
            float centerDepth = linearizeDepth( texture2D( tDepth, vUv ).x );
            float centerCoC = computeCoC( centerDepth, deadZone );
            // Slight near/far bokeh spread while protecting crisp foreground edges from bleeding
            float radiusPx = centerCoC * maxBlurPx;
            if ( radiusPx > 0.20 ) {
              vec3 acc = texture2D( tColor, vUv ).rgb;
              float wSum = 1.0;
              // 12-tap Vogel disc
              const float GOLDEN = 2.39996323;
              for ( int i = 1; i <= 12; i++ ) {
                float fi = float( i );
                float r = sqrt( fi / 12.0 ) * radiusPx;
                float theta = fi * GOLDEN;
                vec2 sUv = clamp( vUv + vec2( cos( theta ), sin( theta ) ) * r * texel, 0.001, 0.999 );
                float sDepth = linearizeDepth( texture2D( tDepth, sUv ).x );
                float sCoC = computeCoC( sDepth, deadZone );
                // Prevent sharp foreground ants from bleeding onto blurred distant background
                float w = ( sDepth < centerDepth - 2.0 ) ? sCoC : mix( 0.35, 1.0, sCoC );
                acc += texture2D( tColor, sUv ).rgb * w;
                wSum += w;
              }
              col = acc / wSum;
            } else {
              col = texture2D( tColor, vUv ).rgb;
            }
          } else {
            col = texture2D( tColor, vUv ).rgb;
          }

          // Subtle corner-only chromatic aberration (zero across central 70%)
          vec2 cOff = vUv - 0.5;
          float r2 = dot( cOff, cOff );
          float rEdge = length( cOff ) * 2.0; // 0 center -> ~1.41 corner
          float caAmt = pow( max( 0.0, rEdge - 0.55 ), 2.2 ) * 0.65;
          if ( caAmt > 0.001 ) {
            vec2 dir = normalize( cOff + vec2( 1e-6 ) ) * caAmt * texel;
            col.r = mix( col.r, texture2D( tColor, clamp( vUv + dir, 0.001, 0.999 ) ).r, 0.55 );
            col.b = mix( col.b, texture2D( tColor, clamp( vUv - dir, 0.001, 0.999 ) ).b, 0.55 );
          }

          // Subtle HDR specular micro-bloom / halation on bright highlights (chitin, eyes, honey, glass)
          vec2 bOff1 = vec2( 1.6, 1.6 ) * texel;
          vec2 bOff2 = vec2( 1.6, -1.6 ) * texel;
          vec3 bloom =
            max( vec3( 0.0 ), texture2D( tColor, clamp( vUv + bOff1, 0.001, 0.999 ) ).rgb - 1.35 ) +
            max( vec3( 0.0 ), texture2D( tColor, clamp( vUv - bOff1, 0.001, 0.999 ) ).rgb - 1.35 ) +
            max( vec3( 0.0 ), texture2D( tColor, clamp( vUv + bOff2, 0.001, 0.999 ) ).rgb - 1.35 ) +
            max( vec3( 0.0 ), texture2D( tColor, clamp( vUv - bOff2, 0.001, 0.999 ) ).rgb - 1.35 );
          col += min( bloom * 0.032, vec3( 0.28 ) );

          // Subtle optical lens vignette
          float vig = 1.0 - smoothstep( 0.25, 0.95, r2 * 1.45 ) * 0.075;
          col *= vig;

          // Tone mapping & sRGB conversion ONCE in this pass
          gl_FragColor = vec4( col, 1.0 );
          #include <tonemapping_fragment>
          #include <colorspace_fragment>

          // Light-adaptive CMOS sensor micro-grain applied in output space
          if ( uGrainAmount > 0.0 ) {
            float grain = ( hash12( vUv * uResolution + fract( uTime * 7.31 ) * 213.7 ) - 0.5 ) * uGrainAmount;
            gl_FragColor.rgb = clamp( gl_FragColor.rgb + grain, 0.0, 1.0 );
          }
        }
      `,
    });

    const triGeo = new THREE.BufferGeometry();
    triGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    triGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this._quadMesh = new THREE.Mesh(triGeo, this._material);
    this._quadMesh.frustumCulled = false;
    this._quadScene.add(this._quadMesh);
  }

  resize(drawW, drawH) {
    const w = Math.max(2, Math.floor(drawW));
    const h = Math.max(2, Math.floor(drawH));
    this._material.uniforms.uResolution.value.set(w, h);
    if (!this.enabled || !this.target) return;
    if (this.target.width === w && this.target.height === h) return;

    const oldDepth = this.target.depthTexture;
    this.target.dispose();
    if (oldDepth) oldDepth.dispose();
    this._createTarget(w, h);
    this._material.uniforms.tColor.value = this.target.texture;
    this._material.uniforms.tDepth.value = this.target.depthTexture;
  }

  render(scene, camera, { zoom = 1.0, focusDist = 450.0, grainAmount = 0.006, timeSec = 0.0 } = {}) {
    if (!this.enabled || !this.target) {
      this.renderer.render(scene, camera);
      return;
    }

    const u = this._material.uniforms;
    u.uNear.value = camera.near;
    u.uFar.value = camera.far;
    u.uFocusDist.value = focusDist;
    u.uZoom.value = zoom;
    u.uGrainAmount.value = grainAmount;
    u.uTime.value = timeSec;

    this.renderer.setRenderTarget(this.target);
    this.renderer.clear();
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this._quadScene, this._quadCam);
  }

  dispose() {
    if (this.target) {
      if (this.target.depthTexture) this.target.depthTexture.dispose();
      this.target.dispose();
      this.target = null;
    }
    if (this._quadMesh) this._quadMesh.geometry.dispose();
    if (this._material) this._material.dispose();
  }
}
