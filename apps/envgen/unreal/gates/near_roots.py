"""Measure visible near-blade pixels by their authored roots, not by where their tips bend.

Run with UnrealEditor-Cmd -ExecutePythonScript on a generated synthetic level. Set
ENVGEN_ROOT_EDGE_CM to the world north coordinate of a straight edge in the rasterized
streetscape mask (grass allowed to its north), ENVGEN_ROOT_EAST_CM to a point along it, and
ENVGEN_GATE_OUT to a fresh JSON path. A missing report or passed=false fails the gate.
Roots within 1 cm of the mask edge do not count. The check requires some allowed blades
to survive, not every allowed blade. No assets are saved; world-position offset stays as built.
"""

import json
import os

import unreal as u


def main():
    edge = float(os.environ["ENVGEN_ROOT_EDGE_CM"])
    east = float(os.environ["ENVGEN_ROOT_EAST_CM"])
    actors = u.get_editor_subsystem(u.EditorActorSubsystem)
    world = u.get_editor_subsystem(u.UnrealEditorSubsystem).get_editor_world()
    mesh = u.load_asset("/Game/EnvGen/Generated/SM_GrassTuft_near")
    material = mesh.get_material(0)
    # UV0.xy is each blade's root offset in centimetres. Place the unrotated,
    # unit-scale tuft exactly on the boundary, so UV0.x is its signed distance.
    mat = u.MaterialEditingLibrary
    uv = mat.create_material_expression(material, u.MaterialExpressionTextureCoordinate)
    colour = mat.create_material_expression(material, u.MaterialExpressionCustom)
    colour.set_editor_property("output_type", u.CustomMaterialOutputType.CMOT_FLOAT3)
    root_input = u.CustomInput()
    root_input.set_editor_property("input_name", "RootCm")
    colour.set_editor_property("inputs", [root_input])
    colour.set_editor_property("code", "return float3(RootCm.x < -1, RootCm.x > 1, 0);")
    assert mat.connect_material_expressions(uv, "", colour, "RootCm")
    assert mat.connect_material_property(colour, "", u.MaterialProperty.MP_EMISSIVE_COLOR)
    material.set_editor_property("shading_model", u.MaterialShadingModel.MSM_UNLIT)
    mat.recompile_material(material)
    u.AutomationLibrary.finish_loading_before_screenshot()

    z = 10000.0  # Above all terrain; only the diagnostic tuft is captured.
    tuft = actors.spawn_actor_from_class(u.Actor, u.Vector())
    objects = u.get_engine_subsystem(u.SubobjectDataSubsystem)
    parent = objects.k2_gather_subobject_data_for_instance(tuft)[0]
    params = u.AddNewSubobjectParams(parent_handle=parent, new_class=u.InstancedStaticMeshComponent)
    handle, reason = objects.add_new_subobject(params)
    bfl = u.SubobjectDataBlueprintFunctionLibrary
    instances = bfl.get_object(bfl.get_data(handle))
    if not instances:
        raise RuntimeError(str(reason))
    instances.set_static_mesh(mesh)
    instances.add_instance(u.Transform(location=[edge, east, z]), world_space=True)
    camera = actors.spawn_actor_from_class(u.SceneCapture2D, u.Vector(edge, east, z+75), u.Rotator(pitch=-90))
    capture = camera.capture_component2d
    capture.set_editor_property("projection_type", u.CameraProjectionMode.ORTHOGRAPHIC)
    capture.set_editor_property("ortho_width", 55.0)
    capture.set_editor_property("primitive_render_mode", u.SceneCapturePrimitiveRenderMode.PRM_USE_SHOW_ONLY_LIST)
    capture.show_only_component(instances)
    capture.set_editor_property("capture_source", u.SceneCaptureSource.SCS_SCENE_COLOR_HDR)
    rt = u.RenderingLibrary.create_render_target2d(world, 256, 256, u.TextureRenderTargetFormat.RTF_RGBA16F)
    capture.set_editor_property("texture_target", rt)

    def measure(offset):
        x = edge + offset
        instances.update_instance_transform(0, u.Transform(location=[x, east, z]), True, True, True)
        camera.set_actor_location(u.Vector(x, east, z+75), False, True)
        capture.capture_scene()
        pixels = u.RenderingLibrary.read_render_target_raw(world, rt, False)
        return [sum(p.r > .05 and p.r > 3*p.g for p in pixels), sum(p.g > .05 and p.g > 3*p.r for p in pixels)]

    inside, outside = measure(-200), measure(200)
    forbidden, allowed = measure(0)
    report = {"passed": allowed > 0 and forbidden == 0 and inside == [0, 0] and min(outside) > 0, "tolerance_cm": 1,
              "inside_control": inside, "outside_control": outside,
              "tuft_origin_cm": [edge, east, z], "visible_allowed_pixels": allowed,
              "visible_forbidden_pixels": forbidden}
    with open(os.environ["ENVGEN_GATE_OUT"], "w") as out:
        json.dump(report, out)
    assert report["passed"], report


main()
