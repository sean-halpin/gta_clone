import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import { ATMOSPHERE_UNIFORMS, SKY_VIEW_HEIGHT, SKY_VIEW_WIDTH } from '../lighting/atmosphere';
import { type CityConfig } from '../world/config';
import { createCloudNoise, createWeatherTexture } from './atmosphereTextures';
import { CLOUD_SLICE_FRAGMENT, FULLSCREEN_VERTEX, SKY_FRAGMENT, SKY_VERTEX, SKY_VIEW_FRAGMENT } from './atmosphereShaders';
import { type FarSunOcclusion, SkyFlare } from './skyFlare';
import { SkyTimer } from './skyTiming';
import { RENDER_ORDER } from '../rendering/renderOrder';

const CLOUD_SIZE = 512;

function target(width: number, height: number): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    samples: 0,
  });
  rt.texture.wrapS = THREE.RepeatWrapping;
  return rt;
}

/** Sky texture work is independent of the camera pose and of scene geometry. */
export class AtmosphericSky {
  readonly sun = new THREE.Vector3();
  readonly skyTimer: SkyTimer;
  readonly cloudTimer: SkyTimer;
  readonly lutTimer: SkyTimer;
  lastLutMs = 0;
  lastPmremMs = 0;

  private readonly triangle = new THREE.BufferGeometry()
    .setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    .setIndex([0, 1, 2]);
  private readonly skyView = target(SKY_VIEW_WIDTH, SKY_VIEW_HEIGHT);
  private readonly buffers = [target(CLOUD_SIZE, CLOUD_SIZE), target(CLOUD_SIZE, CLOUD_SIZE)];
  private skyProbeTarget: THREE.WebGLRenderTarget | null = null;
  private skyProbeFrame = 0;
  private readonly weather = createWeatherTexture();
  private readonly noise = createCloudNoise();
  private readonly phaseSun = new THREE.Vector3();
  private readonly moonTangent = new THREE.Vector3();
  private readonly oven = new THREE.Scene();
  private readonly bakeCamera = new THREE.Camera();
  private readonly lutMaterial: THREE.ShaderMaterial;
  private readonly cloudMaterial: THREE.ShaderMaterial;
  private readonly bakeMesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly dome: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly flare: SkyFlare;
  private readonly reflectionScene = new THREE.Scene();
  private readonly reflectionDome: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly cube = new THREE.WebGLCubeRenderTarget(64, { type: THREE.HalfFloatType, depthBuffer: false, stencilBuffer: false, samples: 0 });
  private readonly cubeCamera = new THREE.CubeCamera(0.1, 50, this.cube);
  private readonly pmrem: THREE.PMREMGenerator;
  private reflection: THREE.WebGLRenderTarget | null = null;
  private reflectionPending = true;
  private needsLut = true;
  private lastLutTime = -Infinity;
  private lutKey = '';
  private cloudKey = '';
  private cloudX = 0;
  private cloudReady = false;
  private cloudWrite = 0;
  private night = 0;
  private lightning = 0;
  private disabled: boolean;

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly scene: THREE.Scene, config: CityConfig) {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    // In WebGL2 linear filtering is legal for RGBA16F. Rendering needs EXT_color_buffer_float.
    this.disabled = !gl.getExtension('EXT_color_buffer_float');
    this.skyTimer = new SkyTimer(gl, 1);
    this.lutTimer = new SkyTimer(gl);
    this.cloudTimer = new SkyTimer(gl, 23);
    this.flare = new SkyFlare(config);
    this.pmrem = new THREE.PMREMGenerator(renderer);

    const uniforms = {
      ...ATMOSPHERE_UNIFORMS,
      uSkyView: { value: this.skyView.texture },
      uCloudView: { value: this.buffers[1].texture },
      uHasCloudView: { value: 0 },
      uSunDirection: { value: this.sun },
      uCelestialSun: { value: this.phaseSun },
      uSunTint: { value: new THREE.Color() },
      uSkyZenith: { value: new THREE.Color() },
      uSkyHorizon: { value: new THREE.Color() },
      uGroundBounce: { value: new THREE.Color() },
      uInverseProjection: { value: new THREE.Matrix4() },
      uMoonDirection: { value: new THREE.Vector3() },
      uFlashDirection: { value: new THREE.Vector3() },
      uTurbidity: { value: 2 },
      uMieScale: { value: 1 },
      uCityGlow: { value: 0 },
      uSkyNight: { value: 0 },
      uStars: { value: 0 },
      uSkyTime: { value: 0 },
      uCirrusCoverage: { value: 0 },
      uCirrusDrift: { value: 0 },
      uLightning: { value: 0 },
    };
    this.lutMaterial = new THREE.ShaderMaterial({
      uniforms, vertexShader: FULLSCREEN_VERTEX, fragmentShader: SKY_VIEW_FRAGMENT,
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.cloudMaterial = new THREE.ShaderMaterial({
      uniforms: {
        ...uniforms,
        uCloudWind: { value: new THREE.Vector2() },
        uSunDirection: { value: new THREE.Vector3() },
        uSunTint: { value: new THREE.Color() },
        uSkyNight: { value: 0 },
        uCloudNoise: { value: this.noise },
        uCloudBase: { value: 2000 },
        uCloudThickness: { value: 2000 },
        uCloudDensity: { value: 1 },
        uCloudErosion: { value: 0.5 },
        uStormAbsorption: { value: 1 },
      },
      vertexShader: FULLSCREEN_VERTEX, fragmentShader: CLOUD_SLICE_FRAGMENT,
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.bakeMesh = new THREE.Mesh(this.triangle, this.lutMaterial);
    this.bakeMesh.frustumCulled = false;
    this.oven.add(this.bakeMesh);

    const material = new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uPresentation: { value: 1 } },
      vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT,
      depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth,
      fog: false,
    });
    this.dome = this.makeDome(material);
    this.dome.onBeforeRender = (_r, _s, camera) => {
      material.uniforms.uInverseProjection.value.copy(camera.projectionMatrixInverse);
    };
    this.scene.add(this.dome, this.flare.mesh);

    const reflectionMaterial = new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uPresentation: { value: 0 }, uInverseProjection: { value: new THREE.Matrix4() } },
      vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT,
      depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, toneMapped: false,
    });
    this.reflectionDome = this.makeDome(reflectionMaterial);
    this.reflectionDome.onBeforeRender = (_r, _s, camera) => {
      reflectionMaterial.uniforms.uInverseProjection.value.copy(camera.projectionMatrixInverse);
      reflectionMaterial.uniformsNeedUpdate = true;
    };
    this.reflectionScene.add(this.reflectionDome);
    ATMOSPHERE_UNIFORMS.uWeatherMap.value = this.weather;
    if (!this.disabled) {
      // Allocate the weather resources and link the cloud shader before the first preset switch.
      renderer.initTexture(this.weather);
      renderer.initTexture(this.noise);
      renderer.initRenderTarget(this.skyView);
      for (const buffer of this.buffers) renderer.initRenderTarget(buffer);
      this.bakeMesh.material = this.cloudMaterial;
      renderer.compile(this.oven, this.bakeCamera);
      this.bakeMesh.material = this.lutMaterial;
      renderer.compile(this.oven, this.bakeCamera);
    }
    this.applyConfig();
  }

  private makeDome(material: THREE.ShaderMaterial): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
    const mesh = new THREE.Mesh(this.triangle, material);
    mesh.name = 'sky-dome';
    mesh.renderOrder = RENDER_ORDER.SKY_DOME;
    mesh.frustumCulled = false;
    mesh.receiveShadow = false;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
  }

  applyConfig(): void {
    const { lighting, fogSync, skyDome: config } = CITY_CONFIG;
    const u = this.dome.material.uniforms;
    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    this.sun.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    const hour = lighting.timeOfDay;
    this.night = Math.max(1 - THREE.MathUtils.smoothstep(hour, 5.2, 7.3),
      THREE.MathUtils.smoothstep(hour, 18.0, 20.25));
    this.phaseSun.copy(this.sun);
    this.phaseSun.y = THREE.MathUtils.lerp(this.sun.y, -0.5, this.night);
    this.phaseSun.normalize();
    this.moonTangent.set(0, 1, 0).addScaledVector(this.phaseSun, -this.phaseSun.y).normalize();
    const separation = Math.acos(1 - 2 * THREE.MathUtils.clamp(config.moonPhase, 0, 1));
    u.uMoonDirection.value.copy(this.phaseSun).multiplyScalar(Math.cos(separation))
      .addScaledVector(this.moonTangent, Math.sin(separation)).normalize();

    const horizon = fogSync.enabled ? fogSync.fogColor : config.horizonColor;
    const skyKey = `${angles.sunAzimuth}|${angles.sunElevation}|${config.turbidity}|${config.mieScale}|${horizon}|${config.zenithColor}|${lighting.sunColor}|${this.night.toFixed(2)}|${config.cityGlowIntensity}|${config.cloudMode}`;
    if (skyKey !== this.lutKey) {
      this.lutKey = skyKey;
      this.needsLut = true;
    }
    const cloudKey = `${config.cloudMode}|${config.cloudCoverage}|${config.cloudBase}|${config.cloudThickness}|${config.cloudDensity}|${config.cloudErosion}|${config.stormAbsorption}|${config.cloudSliceDivisor}`;
    if (cloudKey !== this.cloudKey) {
      this.cloudKey = cloudKey;
      this.cloudX = 0;
      this.cloudReady = false;
    }
    this.dome.visible = config.enabled && !this.disabled;
    u.uSkyZenith.value.set(config.zenithColor);
    u.uSkyHorizon.value.set(horizon);
    u.uGroundBounce.value.set(lighting.hemiGroundColor);
    u.uSunTint.value.set(lighting.sunColor);
    const weatherHaze = config.cloudMode === 'dark-stormy' ? 1.48 : config.cloudMode === 'thick-fluffy' ? 1.12 : 1;
    u.uTurbidity.value = config.turbidity * weatherHaze;
    u.uMieScale.value = config.mieScale;
    u.uSkyNight.value = this.night;
    u.uCityGlow.value = config.cityGlowIntensity;
    u.uStars.value = config.starIntensity;
    u.uCirrusCoverage.value = config.cirrusCoverage;
    ATMOSPHERE_UNIFORMS.uCloudCoverage.value = this.dome.visible ? config.cloudCoverage : 0;
    ATMOSPHERE_UNIFORMS.uSkySunDirection.value.copy(this.sun).normalize();
    ATMOSPHERE_UNIFORMS.uMieFogStrength.value = config.mieScale;
    ATMOSPHERE_UNIFORMS.uCityCloudShadowStrength.value = config.cloudShadowStrength;
    const projection = (config.cloudBase + config.cloudThickness * 0.35) / Math.max(0.15, this.sun.y);
    ATMOSPHERE_UNIFORMS.uCloudSunOffset.value.set(this.sun.x * projection, this.sun.z * projection);

    const cu = this.cloudMaterial.uniforms;
    cu.uCloudDensity.value = config.cloudDensity;
    cu.uCloudErosion.value = config.cloudErosion;
    cu.uCloudBase.value = config.cloudBase;
    cu.uCloudThickness.value = config.cloudThickness;
    cu.uStormAbsorption.value = config.stormAbsorption;
    if (config.cloudCoverage <= 0) u.uHasCloudView.value = 0;
    ATMOSPHERE_UNIFORMS.uDirectionalFog.value = this.dome.visible &&
      config.directionalFog && ATMOSPHERE_UNIFORMS.uSkyView.value ? 1 : 0;
  }

  requestReflections(): void {
    this.reflectionPending = true;
  }

  /** Synchronously bakes the initial Sky-View LUT and PMREM cubemap before scene shader pre-warming
   * so Three.js never compiles duplicate `envMap=null` shader variants on frame 1. */
  bakeInitialEnvironment(): void {
    if (this.disabled || !this.dome.visible) return;
    if (this.needsLut) {
      this.renderTarget(this.skyView, this.lutMaterial, this.lutTimer);
      this.needsLut = false;
      this.lastLutTime = 0;
      ATMOSPHERE_UNIFORMS.uSkyView.value = this.skyView.texture;
      ATMOSPHERE_UNIFORMS.uDirectionalFog.value = CITY_CONFIG.skyDome.directionalFog ? 1 : 0;
    }
    this.reflectionPending = false;
    this.cubeCamera.update(this.renderer, this.reflectionScene);
    this.reflection = this.pmrem.fromCubemap(this.cube.texture, this.reflection);
    this.scene.environment = this.reflection.texture;
    // Pre-warm the cloud slice shader once at startup so raising cloudCoverage later compiles 0 programs.
    const warmRt = this.buffers[0];
    const prevScissor = warmRt.scissorTest;
    warmRt.viewport.set(0, 0, 1, 1);
    warmRt.scissor.set(0, 0, 1, 1);
    warmRt.scissorTest = true;
    this.renderTarget(warmRt, this.cloudMaterial, this.cloudTimer);
    warmRt.scissorTest = prevScissor;
    this.cloudReady = false;
    this.cloudX = 0;
  }

  private renderTarget(
    rt: THREE.WebGLRenderTarget,
    material: THREE.ShaderMaterial,
    timer: SkyTimer,
    camera: THREE.Camera = this.bakeCamera,
  ): void {
    const renderer = this.renderer;
    const previous = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    this.bakeMesh.material = material;
    renderer.autoClear = false;
    timer.begin();
    renderer.setRenderTarget(rt);
    renderer.render(this.oven, camera);
    renderer.setRenderTarget(previous);
    timer.end();
    renderer.autoClear = autoClear;
  }

  private renderCloudSlice(): void {
    const write = this.buffers[this.cloudWrite];
    const u = this.cloudMaterial.uniforms;
    if (this.cloudX === 0) {
      // Freeze the direction and wind for all strips of one snapshot.
      u.uCloudWind.value.copy(ATMOSPHERE_UNIFORMS.uCloudWind.value);
      u.uSunDirection.value.copy(this.sun);
      u.uSunTint.value.copy(this.dome.material.uniforms.uSunTint.value);
      u.uSkyNight.value = this.night;
    }
    const size = CLOUD_SIZE / Number(CITY_CONFIG.skyDome.cloudSliceDivisor);
    const width = Number.isFinite(size) && size > 0 ? Math.min(size, CLOUD_SIZE - this.cloudX) : 32;
    write.viewport.set(this.cloudX, 0, width, CLOUD_SIZE);
    write.scissor.copy(write.viewport);
    write.scissorTest = true;
    this.renderTarget(write, this.cloudMaterial, this.cloudTimer);
    this.cloudX += width;
    if (this.cloudX >= CLOUD_SIZE) {
      this.dome.material.uniforms.uCloudView.value = write.texture;
      this.dome.material.uniforms.uHasCloudView.value = 1;
      this.cloudReady = true;
      this.cloudWrite = 1 - this.cloudWrite;
      this.cloudX = 0;
    }
  }

  update(camera: THREE.PerspectiveCamera, dt: number, time: number, quietFrame: boolean,
    farOccluded?: FarSunOcclusion): number {
    if (!this.dome.visible) {
      this.flare.mesh.visible = false;
      return 0;
    }

    this.lastLutMs = 0;
    this.lastPmremMs = 0;
    this.lutTimer.poll();
    this.cloudTimer.poll();
    this.skyTimer.poll();

    const config = CITY_CONFIG.skyDome;
    const u = this.dome.material.uniforms;
    u.uSkyTime.value = time;
    u.uCirrusDrift.value = time * config.cirrusSpeed;
    ATMOSPHERE_UNIFORMS.uCloudWind.value.set(time * config.windSpeed, -time * config.windSpeed * 0.37);
    const bakeLut = this.needsLut && (!ATMOSPHERE_UNIFORMS.uSkyView.value ||
      (quietFrame && time - this.lastLutTime >= 0.055));
    if (bakeLut) {
      const lutStart = performance.now();
      this.renderTarget(this.skyView, this.lutMaterial, this.lutTimer);
      this.lastLutMs = performance.now() - lutStart;
      this.needsLut = false;
      this.lastLutTime = time;
      ATMOSPHERE_UNIFORMS.uSkyView.value = this.skyView.texture;
      ATMOSPHERE_UNIFORMS.uDirectionalFog.value = config.directionalFog ? 1 : 0;
    }

    if (config.cloudMode === 'dark-stormy' && config.sheetLightning && config.lightningFrequency > 0) {
      const flashes = time * config.lightningFrequency / 60;
      const age = (flashes - Math.floor(flashes)) * 60 / config.lightningFrequency;
      this.lightning = age < 0.32 ? Math.exp(-age * 15) + 0.33 * Math.exp(-Math.abs(age - 0.14) * 58) : 0;
      const angle = Math.floor(flashes) * 2.4;
      u.uFlashDirection.value.set(Math.sin(angle) * 0.96, 0.28, Math.cos(angle) * 0.96);
    } else {
      this.lightning = 0;
    }
    u.uLightning.value = this.lightning;

    if (quietFrame && !this.needsLut && !bakeLut && this.reflectionPending && (config.cloudCoverage <= 0 || this.cloudReady)) {
      this.reflectionPending = false;
      const pmremStart = performance.now();
      this.cubeCamera.update(this.renderer, this.reflectionScene);
      this.reflection = this.pmrem.fromCubemap(this.cube.texture, this.reflection);
      this.scene.environment = this.reflection.texture;
      this.lastPmremMs = performance.now() - pmremStart;
    } else if (quietFrame && !bakeLut && config.cloudCoverage > 0) {
      this.renderCloudSlice();
    } else if (quietFrame && !bakeLut && !this.disabled && ++this.skyProbeFrame >= 60) {
      // Measure the isolated sky fragment shader in its own offscreen pass (~1 Hz) so
      // ANGLE/Metal TBDR never mixes queued opaque city work into the sky GPU timer.
      this.skyProbeFrame = 0;
      const pr = this.renderer.getPixelRatio();
      const rawW = Math.max(1, Math.round(this.renderer.domElement.width || (1280 * pr)));
      const rawH = Math.max(1, Math.round(this.renderer.domElement.height || (720 * pr)));
      // Cap isolated probe target to 640x360 so the ~1 Hz timing probe itself never causes a frame hitch.
      const scale = Math.min(1, 640 / rawW, 360 / rawH);
      const w = Math.max(1, Math.round(rawW * scale));
      const h = Math.max(1, Math.round(rawH * scale));
      if (!this.skyProbeTarget || this.skyProbeTarget.width !== w || this.skyProbeTarget.height !== h) {
        this.skyProbeTarget?.dispose();
        this.skyProbeTarget = target(w, h);
        this.skyProbeTarget.texture.wrapS = THREE.ClampToEdgeWrapping;
      }
      this.dome.material.uniforms.uInverseProjection.value.copy(camera.projectionMatrixInverse);
      this.renderTarget(this.skyProbeTarget, this.dome.material, this.skyTimer, camera);
    }

    this.flare.update(camera, this.sun, 1 - this.night, dt, time, farOccluded);
    return this.lightning;
  }

  dispose(): void {
    this.scene.remove(this.dome, this.flare.mesh);
    this.scene.environment = null;
    ATMOSPHERE_UNIFORMS.uSkyView.value = null;
    ATMOSPHERE_UNIFORMS.uDirectionalFog.value = 0;
    ATMOSPHERE_UNIFORMS.uWeatherMap.value = null;
    ATMOSPHERE_UNIFORMS.uCloudCoverage.value = 0;
    this.dome.material.dispose();
    this.reflectionDome.material.dispose();
    this.triangle.dispose();
    this.bakeMesh.removeFromParent();
    this.lutMaterial.dispose();
    this.cloudMaterial.dispose();
    this.skyView.dispose();
    this.skyProbeTarget?.dispose();
    this.skyProbeTarget = null;
    for (const buffer of this.buffers) buffer.dispose();
    this.weather.dispose();
    this.noise.dispose();
    this.reflection?.dispose();
    this.cube.dispose();
    this.pmrem.dispose();
    this.flare.dispose();
    this.skyTimer.dispose();
    this.cloudTimer.dispose();
    this.lutTimer.dispose();
  }
}
