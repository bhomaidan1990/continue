import type { Tool } from "@continuedev/shared";

export const BLENDER_SCENE_REQUEST =
  /^(?:please )?build (?:this|the) (?:2d )?(?:design|image|drawing|sketch)(?: as a (?:textured )?(?:3d )?scene)? in blender[.!]?$/i;

const SHAPES = ["plane", "cube", "cone", "cylinder", "sphere"];
const TEXTURES = ["brick", "noise", "wave", "checker", "none"];
const imageCoordinate = { type: "number", minimum: 0, maximum: 1000 };

export const blenderSceneSchema = {
  type: "object",
  required: ["objects"],
  additionalProperties: false,
  properties: {
    objects: {
      type: "array",
      minItems: 1,
      maxItems: 24,
      items: {
        type: "object",
        required: [
          "name",
          "shape",
          "left",
          "top",
          "right",
          "bottom",
          "color",
          "texture",
        ],
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          shape: { enum: SHAPES },
          left: imageCoordinate,
          top: imageCoordinate,
          right: imageCoordinate,
          bottom: imageCoordinate,
          color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
          texture: { enum: TEXTURES },
        },
      },
    },
  },
};

export const blenderSceneInstruction =
  "List every element of the attached 2D design as JSON objects; skip text labels and the sky. left, top, right and bottom are the element's bounding box on the image, from 0 to 1000 (0,0 is the top-left corner, 1000,1000 the bottom-right corner). shape is plane for the ground, cube for walls, doors and windows, cone for a pitched roof, cylinder for trunks and posts and sphere for round shapes. color is the element's main color as #rrggbb. texture is brick for brick or stone, noise for grass, foliage and rough surfaces, wave for wood, checker for tiles and none for flat colors. Also list the ground strip at the bottom of the image as a plane.";

export interface SceneElement {
  name: string;
  shape: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  color: string;
  texture: string;
}

export interface SceneObject {
  name: string;
  shape: string;
  location: [number, number, number];
  dimensions: [number, number, number];
  color: string;
  texture: string;
}

export function blenderServerId(tools: Tool[]): string | undefined {
  for (const tool of tools) {
    const match = tool.uri?.match(/^mcp:\/\/([^/]+)\/execute_blender_code$/);
    if (match) return decodeURIComponent(match[1]);
  }
}

export function sceneElements(proposal: unknown) {
  const items: unknown[] = Array.isArray(
    (proposal as { objects?: unknown })?.objects,
  )
    ? (proposal as { objects: unknown[] }).objects
    : [];
  const elements: SceneElement[] = [];
  const skipped: string[] = [];
  for (const item of items as Partial<SceneElement>[]) {
    const box = [item?.left, item?.top, item?.right, item?.bottom];
    if (
      typeof item?.name === "string" &&
      item.name.trim() &&
      SHAPES.includes(item.shape ?? "") &&
      TEXTURES.includes(item.texture ?? "") &&
      /^#[0-9a-f]{6}$/i.test(item.color ?? "") &&
      box.every(
        (value) =>
          typeof value === "number" &&
          Number.isFinite(value) &&
          value >= 0 &&
          value <= 1000,
      ) &&
      item.left! < item.right! &&
      item.top! < item.bottom!
    ) {
      elements.push({ ...(item as SceneElement), name: item.name.trim() });
    } else {
      skipped.push(
        typeof item?.name === "string" && item.name.trim()
          ? item.name.trim()
          : "unnamed element",
      );
    }
  }
  return { elements, skipped };
}

export async function designImageFacts(url: string) {
  const bitmap = await createImageBitmap(await (await fetch(url)).blob());
  const context = new OffscreenCanvas(1, 1).getContext("2d")!;
  context.drawImage(
    bitmap,
    bitmap.width / 2,
    bitmap.height - 2,
    1,
    1,
    0,
    0,
    1,
    1,
  );
  const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
  return {
    aspect: bitmap.height / bitmap.width,
    groundColor: `#${[red, green, blue]
      .map((channel) => channel.toString(16).padStart(2, "0"))
      .join("")}`,
  };
}

export function sceneFromElements(
  elements: SceneElement[],
  image: { aspect: number; groundColor: string },
): SceneObject[] {
  const unit = 20 / 1000;
  const vertical = unit * image.aspect;
  const ground = elements.find(
    (element) => element.shape === "plane" && element.bottom >= 900,
  );
  const others = elements.filter((element) => element !== ground);
  const groundLevel = ground
    ? ground.top
    : Math.max(...others.map((element) => element.bottom));
  const centerX = (element: SceneElement) => (element.left + element.right) / 2;
  const width = (element: SceneElement) =>
    (element.right - element.left) * unit;
  const containerOf = (element: SceneElement) =>
    others.find(
      (other) =>
        other !== element &&
        other.shape === "cube" &&
        element.left >= other.left &&
        element.right <= other.right &&
        element.top >= other.top &&
        element.bottom <= other.bottom,
    );
  const objects: SceneObject[] = [
    {
      name: ground?.name ?? "Ground",
      shape: "plane",
      location: [0, 0, 0],
      dimensions: [30, 30, 0],
      color: ground?.color ?? image.groundColor,
      texture: ground?.texture ?? "noise",
    },
  ];
  for (const element of others) {
    const container = containerOf(element);
    const roof =
      element.shape === "cube" && !container
        ? others.find(
            (other) =>
              other.shape === "cone" &&
              other.left <= centerX(element) &&
              other.right >= centerX(element) &&
              other.bottom > element.top &&
              other.bottom < element.bottom,
          )
        : undefined;
    const top = roof ? roof.bottom : element.top;
    const height = (element.bottom - top) * vertical;
    const flat = !!container || element.shape === "plane";
    objects.push({
      name: element.name,
      shape: flat ? "cube" : element.shape,
      location: [
        (centerX(element) - 500) * unit,
        container ? -width(container) / 2 - 0.025 : 0,
        (groundLevel - element.bottom) * vertical + height / 2,
      ],
      dimensions: [width(element), flat ? 0.05 : width(element), height],
      color: element.color,
      texture: element.texture,
    });
  }
  return objects;
}

const BUILD_SCENE = `collection = bpy.data.collections.get("Design Scene")
if collection:
    for old in list(collection.objects):
        bpy.data.objects.remove(old, do_unlink=True)
else:
    collection = bpy.data.collections.new("Design Scene")
    bpy.context.scene.collection.children.link(collection)
textures = {"brick": "ShaderNodeTexBrick", "noise": "ShaderNodeTexNoise", "wave": "ShaderNodeTexWave", "checker": "ShaderNodeTexChecker"}
def keep(obj, name):
    for owner in list(obj.users_collection):
        owner.objects.unlink(obj)
    collection.objects.link(obj)
    obj.name = name
def linear(hex_color):
    channels = [int(hex_color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels) + (1,)
for item in objects:
    shape = item["shape"]
    if shape == "plane":
        bpy.ops.mesh.primitive_plane_add(size=1)
    elif shape == "cube":
        bpy.ops.mesh.primitive_cube_add(size=1)
    elif shape == "cone":
        bpy.ops.mesh.primitive_cone_add(vertices=4, radius1=math.sqrt(0.5), depth=1, rotation=(0, 0, math.pi / 4))
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
    elif shape == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(radius=0.5, depth=1)
    else:
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.5)
    obj = bpy.context.active_object
    keep(obj, item["name"])
    obj.location = item["location"]
    obj.dimensions = item["dimensions"]
    color = linear(item["color"])
    shade = tuple(c * 0.6 for c in color[:3]) + (1,)
    material = bpy.data.materials.new(item["name"])
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    shader = nodes["Principled BSDF"]
    texture = textures.get(item["texture"])
    if texture is None:
        shader.inputs["Base Color"].default_value = color
    else:
        node = nodes.new(texture)
        mapping = nodes.new("ShaderNodeMapping")
        mapping.inputs["Rotation"].default_value[2] = math.pi / 2
        links.new(nodes.new("ShaderNodeTexCoord").outputs["UV"], mapping.inputs["Vector"])
        links.new(mapping.outputs["Vector"], node.inputs["Vector"])
        node.inputs["Scale"].default_value = 3 * max(item["dimensions"])
        if "Color1" in node.inputs:
            node.inputs["Color1"].default_value = color
            node.inputs["Color2"].default_value = shade
            links.new(node.outputs["Color"], shader.inputs["Base Color"])
        else:
            ramp = nodes.new("ShaderNodeValToRGB")
            ramp.color_ramp.elements[0].color = shade
            ramp.color_ramp.elements[1].color = color
            links.new(node.outputs["Fac"], ramp.inputs["Fac"])
            links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    obj.data.materials.append(material)
bpy.ops.object.light_add(type="SUN", rotation=(0.8, 0.2, 0.6))
keep(bpy.context.active_object, "Design Sun")
bpy.context.active_object.data.energy = 3
print(json.dumps(sorted(obj.name for obj in collection.objects)))`;

export function blenderSceneCode(objects: SceneObject[]): string {
  return `import bpy, json, math\nobjects = json.loads(${JSON.stringify(JSON.stringify(objects))})\n${BUILD_SCENE}`;
}
