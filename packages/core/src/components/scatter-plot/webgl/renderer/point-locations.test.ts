import { describe, it, expect } from 'vitest';
import { resolvePointLocations } from './point-locations';

function mockGL() {
  const program = {} as WebGLProgram;
  const attribNames = [
    'a_dataPosition',
    'a_pointSize',
    'a_color',
    'a_labelCount',
    'a_shape',
    'a_predicted',
    'a_record',
    'a_prevPosition',
  ];
  return {
    program,
    gl: {
      getAttribLocation: (_p: WebGLProgram, name: string) => attribNames.indexOf(name),
      getUniformLocation: (_p: WebGLProgram, name: string) =>
        ({ name }) as unknown as WebGLUniformLocation,
    } as unknown as WebGL2RenderingContext,
  };
}

describe('resolvePointLocations', () => {
  it('resolves all point attributes by their shader names', () => {
    const { gl, program } = mockGL();
    const { attribs } = resolvePointLocations(gl, program);
    expect(attribs).toEqual({
      dataPosition: 0,
      size: 1,
      color: 2,
      labelCount: 3,
      shape: 4,
      predicted: 5,
      record: 6,
      prevPosition: 7,
    });
  });

  it('resolves all point uniforms by their shader names', () => {
    const { gl, program } = mockGL();
    const { uniforms } = resolvePointLocations(gl, program);
    expect(Object.keys(uniforms).sort()).toEqual(
      [
        'dpr',
        'morph',
        'pointScale',
        'gamma',
        'labelColors',
        'labelTextureSize',
        'maxLabels',
        'knockoutColor',
        'maxPointSize',
        'hollowFadeGain',
        'lightRimBound',
        'labelAtlasCapacity',
        'resolution',
        'transform',
        'recordStyle',
        'recordStyleOn',
        'marks',
        'marksOn',
        'markPass',
        'markedOpacity',
        'unmarkedOpacity',
      ].sort(),
    );
    expect((uniforms.markPass as unknown as { name: string }).name).toBe('u_markPass');
    expect((uniforms.recordStyle as unknown as { name: string }).name).toBe('u_recordStyle');
    expect((uniforms.resolution as unknown as { name: string }).name).toBe('u_resolution');
    expect((uniforms.maxLabels as unknown as { name: string }).name).toBe('u_maxLabels');
    expect((uniforms.knockoutColor as unknown as { name: string }).name).toBe('u_knockoutColor');
    expect((uniforms.pointScale as unknown as { name: string }).name).toBe('u_pointScale');
    expect((uniforms.morph as unknown as { name: string }).name).toBe('u_morph');
  });
});
