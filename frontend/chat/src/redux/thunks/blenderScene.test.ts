import type { Tool } from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import {
  BLENDER_SCENE_REQUEST,
  blenderSceneCode,
  blenderServerId,
  sceneElements,
  sceneFromElements,
} from "./blenderScene";

const house = {
  name: "House",
  shape: "cube",
  left: 300,
  top: 300,
  right: 600,
  bottom: 700,
  color: "#b22222",
  texture: "brick",
};
const roof = { ...house, name: "Roof", shape: "cone", top: 200, bottom: 400 };
const window = {
  ...house,
  name: "Window",
  shape: "plane",
  left: 350,
  right: 400,
  top: 450,
  bottom: 500,
};

describe("blenderScene", () => {
  it("recognizes the build request", () => {
    expect(BLENDER_SCENE_REQUEST.test("Build this design in Blender")).toBe(
      true,
    );
    expect(BLENDER_SCENE_REQUEST.test("What is Blender?")).toBe(false);
  });

  it("keeps valid elements and names the invalid ones", () => {
    const { elements, skipped } = sceneElements({
      objects: [
        house,
        { ...house, name: "Upside down", top: 800 },
        { ...house, name: "Bad color", color: "red" },
      ],
    });
    expect(elements.map((element) => element.name)).toEqual(["House"]);
    expect(skipped).toEqual(["Upside down", "Bad color"]);
  });

  it("puts windows on the wall front, trims walls under roofs and adds a sampled ground", () => {
    const [ground, wall, top, pane] = sceneFromElements([house, roof, window], {
      aspect: 1,
      groundColor: "#56a03c",
    });
    expect(ground).toMatchObject({
      shape: "plane",
      color: "#56a03c",
      texture: "noise",
    });
    expect(wall.dimensions[2]).toBeCloseTo(6);
    expect(wall.location[2]).toBeCloseTo(3);
    expect(top.location[2]).toBeCloseTo(8);
    expect(pane.shape).toBe("cube");
    expect(pane.dimensions[1]).toBe(0.05);
    expect(pane.location[1]).toBeLessThan(-wall.dimensions[1] / 2);
  });

  it("embeds the scene as a JSON literal", () => {
    const objects = sceneFromElements([house], {
      aspect: 0.75,
      groundColor: "#000000",
    });
    const literal = blenderSceneCode(objects).match(/json\.loads\((.*)\)/)![1];
    expect(JSON.parse(JSON.parse(literal))).toEqual(objects);
  });

  it("finds the server that offers execute_blender_code", () => {
    expect(
      blenderServerId([
        { uri: "mcp://my%20blender/execute_blender_code" } as Tool,
      ]),
    ).toBe("my blender");
    expect(blenderServerId([{ uri: "mcp://x/other" } as Tool])).toBe(undefined);
  });
});
