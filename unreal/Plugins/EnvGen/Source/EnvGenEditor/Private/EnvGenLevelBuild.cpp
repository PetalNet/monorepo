#include "EnvGenLevelBuild.h"
#include "EnvGenAtmosphere.h"
#include "EnvGenContext.h"
#include "EnvGenStreetscape.h"
#include "EnvGenArchitecture.h"

#include "AssetRegistry/AssetRegistryModule.h"
#include "Components/InstancedSkinnedMeshComponent.h"
#include "Components/InstancedStaticMeshComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Dom/JsonObject.h"
#include "Engine/SkinnedAsset.h"
#include "Engine/StaticMesh.h"
#include "Engine/StaticMeshActor.h"
#include "Engine/StaticMesh.h"
#include "Engine/Texture2D.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "EnvGenGameMode.h"
#include "EnvGenSiteInfo.h"
#include "FileHelpers.h"
#include "GameFramework/PlayerStart.h"
#include "GameFramework/WorldSettings.h"
#include "HAL/FileManager.h"
#include "IImageWrapper.h"
#include "IImageWrapperModule.h"
#include "Landscape.h"
#include "LandscapeComponent.h"
#include "LandscapeGrassType.h"
#include "LandscapeEdit.h"
#include "LandscapeInfo.h"
#include "LandscapeLayerInfoObject.h"
#include "LandscapeProxy.h"
#include "MaterialEditingLibrary.h"
#include "Materials/Material.h"
#include "Materials/MaterialExpressionAdd.h"
#include "Materials/MaterialExpressionAppendVector.h"
#include "Materials/MaterialExpressionCameraPositionWS.h"
#include "Materials/MaterialExpressionDistance.h"
#include "Materials/MaterialExpressionEyeAdaptation.h"
#include "Materials/MaterialExpressionSaturate.h"
#include "Materials/MaterialExpressionSubtract.h"
#include "Materials/MaterialExpressionTransformPosition.h"
#include "Materials/MaterialExpressionTransform.h"
#include "Materials/MaterialExpressionComponentMask.h"
#include "Materials/MaterialExpressionConstant.h"
#include "Materials/MaterialExpressionConstant3Vector.h"
#include "Materials/MaterialExpressionCustom.h"
#include "Materials/MaterialExpressionDivide.h"
#include "Materials/MaterialExpressionLandscapeLayerBlend.h"
#include "Materials/MaterialExpressionLandscapeGrassOutput.h"
#include "Materials/MaterialExpressionLandscapeLayerCoords.h"
#include "Materials/MaterialExpressionLandscapeLayerSample.h"
#include "Materials/MaterialExpressionLinearInterpolate.h"
#include "Materials/MaterialExpressionMultiply.h"
#include "Materials/MaterialExpressionMin.h"
#include "Materials/MaterialExpressionOneMinus.h"
#include "Materials/MaterialExpressionAbs.h"
#include "Materials/MaterialExpressionFloor.h"
#include "Materials/MaterialExpressionObjectPositionWS.h"
#include "Materials/MaterialExpressionPerInstanceRandom.h"
#include "Materials/MaterialExpressionPower.h"
#include "Materials/MaterialExpressionSmoothStep.h"
#include "Materials/MaterialExpressionVertexColor.h"
#include "Materials/MaterialExpressionVertexInterpolator.h"
#include "Materials/MaterialExpressionWorldPosition.h"
#include "Materials/MaterialExpressionVertexNormalWS.h"
#include "Materials/MaterialExpressionTextureCoordinate.h"
#include "Materials/MaterialExpressionTextureObject.h"
#include "Materials/MaterialExpressionTime.h"
#include "PhysicsEngine/BodySetup.h"
#include "StaticMeshCompiler.h"
#include "Materials/MaterialExpressionTextureSample.h"
#include "MeshDescription.h"
#include "Misc/CommandLine.h"
#include "Misc/FileHelper.h"
#include "RHIGlobals.h"
#include "Misc/PackageName.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "Misc/SecureHash.h"
#include "Modules/ModuleManager.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"
#include "StaticMeshAttributes.h"
#include "UObject/Package.h"
#include "UObject/UObjectIterator.h"

DEFINE_LOG_CATEGORY_STATIC(LogEnvGen, Log, All);

namespace
{
	const TCHAR* OwnedPath = TEXT("/Game/EnvGen/");
	const TCHAR* GeneratedPath = TEXT("/Game/EnvGen/Generated");
	const TCHAR* DefaultMapPath = TEXT("/Game/EnvGen/Maps/Site");
	const FName GrassLayer(TEXT("grass"));
	const FName PavedLayer(TEXT("paved"));
	const FName SoilLayer(TEXT("soil"));
	constexpr int32 DetailPixels = 256;
	// A class edge between two weightmap vertices is a straight ramp, which at the camera's distance reads as a blur
	// several metres wide. The material cuts the ramp to this fraction either side of 0.5 and lets the relief map
	// move the cut a little: a look, not a measurement.
	constexpr float EdgeSharpness = 0.35f;
	constexpr float ReliefInfluence = 0.15f;
	// How far a traced surface point may sit from the height the manifest says it should have.
	constexpr double SurfaceToleranceCm = 5.0;
	// The engine merges Landscape edit layers over several frames after an import.
	constexpr int32 MinMergeFrames = 10;
	constexpr float MergeTimeoutSeconds = 300;
	// How far a merged layer weight may sit from the imported one, out of 255.
	constexpr int32 WeightTolerance = 2;
	// How many trees, spread through the inventory, the build traces down onto to check their collision.
	constexpr int32 TreeChecks = 25;
	// The ground beyond the outermost surface: a flat plane this wide, this far under that surface's lowest point.
	constexpr double HorizonSizeCm = 5.0e6;
	constexpr double HorizonSinkCm = 100;
	// Where the build checks the surface and the layer weights: fractions of the tile along north and east, spread unevenly.
	const double CheckPoints[][2] = {{0.5, 0.5}, {0.1, 0.2}, {0.9, 0.2}, {0.15, 0.85}, {0.8, 0.9}, {0.33, 0.61}, {0.72, 0.41}, {0.05, 0.5}, {0.5, 0.95}};


	/** A scanned ground material for one class: four maps and how much ground one repeat covers. */
	struct FScan
	{
		double SizeCm = 0;
		int32 Width = 0, Height = 0;
		TArray64<uint8> Colour, Normal, Rough, Relief;
		FLinearColor MeanColour = FLinearColor::Black;
	};

	/** One surface class: its weightmap, indexed like the heightmap. */
	struct FLayer
	{
		FName Name;
		FString File;
		TArray64<uint8> Weights;
		ULandscapeLayerInfoObject* Info = nullptr;
		FScan Scan;
		// The class's average photo colour in linear light, from the manifest.
		FLinearColor MeanColour = FLinearColor::Gray;
		TOptional<FLinearColor> OrthoMean;
		UTexture2D* Colour = nullptr;
		UTexture2D* Normal = nullptr;
		UTexture2D* Rough = nullptr;
		UTexture2D* Relief = nullptr;
	};

	/** A Landscape vertex where the manifest says what each class weighs, worked out from the weightmaps by position. */
	struct FCheckPoint
	{
		int32 East = 0;
		int32 North = 0;
		TMap<FName, int32> Weights;
	};

	/** One Landscape to import: the detailed tile, or the coarse surround. */
	struct FSurface
	{
		FString HeightmapFile;
		FString ColourFile;
		int32 Vertices = 0;
		int32 SectionQuads = 0;
		int32 SectionsPerComponent = 0;
		FVector LocationCm = FVector::ZeroVector;
		FVector Scale = FVector::OneVector;
	};

	struct FNearSectionPrior
	{
		FVector2f TipTwistMagnitudeRad, CupDepthHalfWidth;
	};

	struct FBentBladeShape
	{
		FVector2f PeakHeightFactor, SpanHeightRatio, Arch;
		TOptional<FNearSectionPrior> Section;
	};

	/** One kind of tuft, from the manifest's `turf`: its size, how many per 100 square metres, and how far out it is drawn. */
	struct FTuftVariety
	{
		FName Name;
		int32 Blades = 0;
		float RadiusCm = 0, HeightMinCm = 0, HeightMaxCm = 0, WidthMinCm = 0, WidthMaxCm = 0, DensityPer100M2 = 0, ScaleMin = 1, ScaleMax = 1;
		int32 StartCullCm = 0, EndCullCm = 0;
		// The tuft grows in from nothing to full size between these distances from the camera; both 0 for always full.
		float AppearFromCm = 0, AppearFullCm = 0;
		bool bCastsShadow = true;
		TOptional<FBentBladeShape> BentShape;
	};

	struct FTurf
	{
		TArray<FTuftVariety> Varieties;
		FString GrowthFile;
		float RootShade = 1, TipShade = 1;
		// What a single blade's colour is, as multipliers of the ground's colour under it, each as likely as the next:
		// measured with the grain. One white entry when the build has no grain.
		TArray<FLinearColor> BladeColours;
		FString ConditionFile, ColourConditionFile, NearConditionFile;
		TMap<FString, FString> ControlSha1;
		int32 ControlPixels = 0;
		TArray<FLinearColor> FieldGreen, FieldDry;
		TArray<FVector3f> FieldMix;
		FLinearColor FieldSoil;
		bool bSoilCandidateIsBareSoil = true;
		float CalibrationFadeStartCm = 0, CalibrationFadeEndCm = 0;
		float DryTuftMinCm = 0, DryTuftMaxCm = 0;
		float LawnRepeatCm = 100, DryHeightRatio = 1, EdgeMowingHeightRatio = 1;
		int32 LawnPixelsPerM = 512, LawnLeavesPerM2 = 16000;
		TOptional<float> LawnPaletteLeafShare;
		float GrazingViewSineStart = 0, GrazingViewSineEnd = 0;
	};

	/** One tree of the inventory: where it stands from the tile centre, and its measured size. */
	struct FTree
	{
		double EastM = 0, NorthM = 0, HeightM = 0, CrownRadiusM = 0, YawDeg = 0;
		// From the species' inventory records; without them the trunk and crown have no collision.
		double TrunkDiameterM = 0, CrownRatio = 0, VisualCrownScale = 1;
		FName Kind;
	};

	/** One building of the inventory: its footprint rings in metres from the tile centre, and what the pipeline measured. */
	struct FBuilding
	{
		double EastM = 0, NorthM = 0, HeightM = 0;
		FLinearColor RoofAlbedo = FLinearColor::Black;
		// Outer ring first, then holes; each point is (east, north). Triangles index the rings' points in order.
		TArray<TArray<FVector2D>> Rings;
		TArray<FIntVector> RoofTriangles;
		EnvGenArchitecture::FStyle Architecture;
		FVector2D RoofCheckPoint = FVector2D::ZeroVector;
		// Where the roof stands once placed, in centimetres, for the build's own check.
		double TopCm = 0;
		double TerrainLiftCm = 0;
	};

	/** A tree mesh the engine ships, with the size it has before scaling, read from its bounds. */
	struct FTreeMesh
	{
		FName Kind;
		USkinnedAsset* Asset = nullptr;
		double HeightCm = 0, RadiusCm = 0;
		UInstancedSkinnedMeshComponent* Instances = nullptr;
	};

	struct FManifest
	{
		FString Directory;
		// The tree inventory's file, when the build has one.
		FString TreesFile;
		// The building inventory's file, the albedo every wall has, and the roughness of walls and roofs.
		FString BuildingsFile;
		float WallAlbedo = 0.25f, RoofRoughness = 0.85f;
		// The photo's fine detail as a ratio to the macro colour: file, and how 8 bits map to a power of two.
		FString RatioFile;
		FString StreetscapeMaskFile;
		double RatioLog2Range = 1, RatioZero = 127;
		// The centimetre-scale grain of grass, measured from a survey orthophoto: file, how 8 bits map to a power of two,
		// and how much ground one repeat covers.
		FString GrainFile;
		double GrainLog2Range = 1, GrainZero = 127, GrainRepeatCm = 0, GrainSharpCm = 0, GrainNearShare = 1;
		// How each of red, green and blue goes with the grain's luminance, as a slope in logarithms: the grain's colour.
		FLinearColor GrainTint = FLinearColor(1, 1, 1);
		// The survey orthophoto's ratio at its own pixel size, one channel, where its footprint is: file, how 8 bits map to
		// a power of two, and where the file lies in the tile in metres from its south-west corner.
		FString ProcfillGrowthFile, ProcfillDebugFile;
		FString SurveyFile;
		bool bSurveyWeighted = false;
		double SurveyLog2Range = 1, SurveyZero = 127, SurveyWestM = 0, SurveySouthM = 0, SurveyEastM = 1, SurveyNorthM = 1;
		FString OrthoMasksFile, OrthoColourFile;
		FString FallbackWeightsFile;
		double OrthoWestM = 0, OrthoSouthM = 0, OrthoEastM = 1, OrthoNorthM = 1;
		bool bProcfillDebugView = false;
		bool bProcfillSurfaceOverride = false;
		FTurf Turf;
		FSurface Tile;
		TOptional<FSurface> Surround;
		FString GeometryColourFile;
		TArray<FLayer> Layers;
		TArray<FCheckPoint> CheckPoints;
		FEnvGenLighting Lighting;
		// Photo colour in linear light times this is albedo; fitted to surfaces of known reflectance.
		float AlbedoScale = 0.5f;
		double TileSizeCm = 0;
		double GridToWorldYawDeg = 0;
		TSharedPtr<FJsonObject> Georeference;
		TSharedPtr<FJsonObject> StencilClasses;
	};

	FVector ReadVector(const TArray<TSharedPtr<FJsonValue>>& Values)
	{
		return FVector(Values[0]->AsNumber(), Values[1]->AsNumber(), Values[2]->AsNumber());
	}

	FSurface ReadSurface(const FJsonObject& Block, const FString& ColourFile)
	{
		FSurface Out;
		Out.HeightmapFile = Block.GetStringField(TEXT("heightmap"));
		Out.ColourFile = ColourFile;
		Out.Vertices = Block.GetIntegerField(TEXT("vertices"));
		Out.SectionQuads = Block.GetIntegerField(TEXT("section_quads"));
		Out.SectionsPerComponent = Block.GetIntegerField(TEXT("sections_per_component"));
		Out.LocationCm = ReadVector(Block.GetArrayField(TEXT("location_cm")));
		Out.Scale = ReadVector(Block.GetArrayField(TEXT("scale")));
		return Out;
	}

	bool LoadManifest(const FString& Path, FManifest& Out, FString& Error)
	{
		FString Text;
		TSharedPtr<FJsonObject> Root;
		if (!FFileHelper::LoadFileToString(Text, *Path) || !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root)
		{
			Error = FString::Printf(TEXT("cannot read %s as JSON"), *Path);
			return false;
		}
		if (!FParse::Param(FCommandLine::Get(), TEXT("EnvGenInternalBuild")) &&
			(!Root->HasTypedField<EJson::Boolean>(TEXT("internal_only")) || Root->GetBoolField(TEXT("internal_only"))))
		{
			Error = TEXT("internal or unclassified manifest: rebuild from permitted sources, or pass -EnvGenInternalBuild for private work");
			return false;
		}
		const TSharedPtr<FJsonObject>* Landscape = nullptr;
		const TSharedPtr<FJsonObject>* Macro = nullptr;
		const TSharedPtr<FJsonObject>* Tile = nullptr;
		const TSharedPtr<FJsonObject>* Geo = nullptr;
		const TSharedPtr<FJsonObject>* Stencil = nullptr;
		const TSharedPtr<FJsonObject>* Surface = nullptr;
		const TArray<TSharedPtr<FJsonValue>>* Layers = nullptr;
		if (!Root->TryGetObjectField(TEXT("surface"), Surface) || !(*Surface)->TryGetArrayField(TEXT("layers"), Layers) || Layers->IsEmpty())
		{
			Error = TEXT("the manifest needs surface.layers, one weightmap per surface class");
			return false;
		}
		const TArray<TSharedPtr<FJsonValue>>* Points = nullptr;
		(*Surface)->TryGetStringField(TEXT("fallback_weights"), Out.FallbackWeightsFile);
		if (!(*Surface)->TryGetArrayField(TEXT("check_points"), Points) || Points->IsEmpty())
		{
			Error = TEXT("the manifest needs surface.check_points, where each class should be found");
			return false;
		}
		for (const TSharedPtr<FJsonValue>& Value : *Points)
		{
			FCheckPoint& Point = Out.CheckPoints.AddDefaulted_GetRef();
			Point.East = Value->AsObject()->GetIntegerField(TEXT("east"));
			Point.North = Value->AsObject()->GetIntegerField(TEXT("north"));
			for (const auto& Weight : Value->AsObject()->GetObjectField(TEXT("weights"))->Values)
			{
				Point.Weights.Add(FName(*Weight.Key), int32(Weight.Value->AsNumber()));
			}
		}
		for (const TSharedPtr<FJsonValue>& Value : *Layers)
		{
			FLayer& Layer = Out.Layers.AddDefaulted_GetRef();
			Layer.Name = FName(*Value->AsObject()->GetStringField(TEXT("name")));
			Layer.File = Value->AsObject()->GetStringField(TEXT("file"));
			const TArray<TSharedPtr<FJsonValue>>* Mean = nullptr;
			if (Value->AsObject()->TryGetArrayField(TEXT("mean_linear_rgb"), Mean) && Mean->Num() == 3)
			{
				Layer.MeanColour = FLinearColor(float((*Mean)[0]->AsNumber()), float((*Mean)[1]->AsNumber()), float((*Mean)[2]->AsNumber()));
			}
			if (Layer.Name != GrassLayer && Layer.Name != PavedLayer && Layer.Name != SoilLayer)
			{
				Error = FString::Printf(TEXT("surface layer '%s' has no look in the ground material; known layers are grass, paved and soil"), *Layer.Name.ToString());
				return false;
			}
		}
		if (!Root->TryGetObjectField(TEXT("landscape"), Landscape) || !Root->TryGetObjectField(TEXT("macro_colour"), Macro) ||
			!Root->TryGetObjectField(TEXT("tile"), Tile) || !Root->TryGetObjectField(TEXT("georeference"), Geo) ||
			!Root->TryGetObjectField(TEXT("stencil_classes"), Stencil))
		{
			Error = TEXT("the manifest needs landscape, macro_colour, tile, georeference and stencil_classes");
			return false;
		}
		Out.Directory = FPaths::GetPath(Path);
		Out.Tile = ReadSurface(**Landscape, (*Macro)->GetStringField(TEXT("file")));
		const TSharedPtr<FJsonObject>* Context = nullptr;
		if (Root->TryGetObjectField(TEXT("context"), Context))
		{
			Out.Surround = ReadSurface(**Context, (*Context)->GetStringField(TEXT("colour")));
			(*Context)->TryGetStringField(TEXT("geometry_colour"), Out.GeometryColourFile);
		}
		Out.TileSizeCm = (*Tile)->GetNumberField(TEXT("size_m")) * 100;
		if (!FMath::IsFinite(Out.TileSizeCm) || Out.TileSizeCm <= 0
			|| !FMath::IsFinite(Out.Tile.Scale.X) || Out.Tile.Scale.X <= 0
			|| !FMath::IsFinite(Out.Tile.Scale.Y) || Out.Tile.Scale.Y <= 0)
		{
			Error = TEXT("tile size and horizontal terrain scale must be finite and positive");
			return false;
		}
		Out.Georeference = *Geo;
		Out.StencilClasses = *Stencil;
		const TSharedPtr<FJsonObject>* Albedo = nullptr;
		const TSharedPtr<FJsonObject>* Light = nullptr;
		if (!(*Surface)->TryGetObjectField(TEXT("albedo"), Albedo) || !Root->TryGetObjectField(TEXT("lighting"), Light))
		{
			Error = TEXT("the manifest needs surface.albedo and lighting");
			return false;
		}
		const TSharedPtr<FJsonObject>* Ratio = nullptr;
		if (Root->TryGetObjectField(TEXT("detail"), Ratio))
		{
			Out.RatioFile = (*Ratio)->GetStringField(TEXT("file"));
			Out.RatioLog2Range = (*Ratio)->GetNumberField(TEXT("log2_range"));
			Out.RatioZero = (*Ratio)->GetNumberField(TEXT("zero"));
		}
		const TSharedPtr<FJsonObject>* Procfill = nullptr;
		if (Root->TryGetObjectField(TEXT("procfill"), Procfill))
		{
			Out.ProcfillGrowthFile = (*Procfill)->GetStringField(TEXT("growth_file"));
			Out.ProcfillDebugFile = (*Procfill)->GetStringField(TEXT("debug_file"));
			(*Procfill)->TryGetBoolField(TEXT("debug_view"), Out.bProcfillDebugView);
			(*Procfill)->TryGetBoolField(TEXT("override_native_surface"), Out.bProcfillSurfaceOverride);
		}
		const TSharedPtr<FJsonObject>* Survey = nullptr;
		if (Root->TryGetObjectField(TEXT("survey_detail"), Survey) && (*Survey)->HasField(TEXT("file")))
		{
			Out.SurveyFile = (*Survey)->GetStringField(TEXT("file"));
			FString WeightChannel;
			if ((*Survey)->TryGetStringField(TEXT("weight_channel"), WeightChannel))
			{
				if (WeightChannel != TEXT("alpha"))
				{
					UE_LOG(LogEnvGen, Error, TEXT("unsupported survey detail weight channel: %s"), *WeightChannel);
					return false;
				}
				Out.bSurveyWeighted = true;
			}
			Out.SurveyLog2Range = (*Survey)->GetNumberField(TEXT("log2_range"));
			Out.SurveyZero = (*Survey)->GetNumberField(TEXT("zero"));
			Out.SurveyWestM = (*Survey)->GetNumberField(TEXT("west_m"));
			Out.SurveySouthM = (*Survey)->GetNumberField(TEXT("south_m"));
			Out.SurveyEastM = (*Survey)->GetNumberField(TEXT("east_extent_m"));
			Out.SurveyNorthM = (*Survey)->GetNumberField(TEXT("north_extent_m"));
		}
		const TSharedPtr<FJsonObject>* Grain = nullptr;
		if (Root->TryGetObjectField(TEXT("grain"), Grain) && (*Grain)->HasField(TEXT("file")))
		{
			Out.GrainFile = (*Grain)->GetStringField(TEXT("file"));
			Out.GrainLog2Range = (*Grain)->GetNumberField(TEXT("log2_range"));
			Out.GrainZero = (*Grain)->GetNumberField(TEXT("zero"));
			Out.GrainRepeatCm = (*Grain)->GetNumberField(TEXT("repeat_m")) * 100;
			Out.GrainSharpCm = (*Grain)->GetNumberField(TEXT("sharp_distance_m")) * 100;
			Out.GrainNearShare = (*Grain)->GetNumberField(TEXT("near_share"));
			const TArray<TSharedPtr<FJsonValue>>& Tint = (*Grain)->GetArrayField(TEXT("tint"));
			Out.GrainTint = FLinearColor(float(Tint[0]->AsNumber()), float(Tint[1]->AsNumber()), float(Tint[2]->AsNumber()));
			for (const TSharedPtr<FJsonValue>& Value : (*Grain)->GetArrayField(TEXT("blade_colours")))
			{
				const TArray<TSharedPtr<FJsonValue>>& Colour = Value->AsArray();
				Out.Turf.BladeColours.Add(FLinearColor(float(Colour[0]->AsNumber()), float(Colour[1]->AsNumber()), float(Colour[2]->AsNumber())));
			}
		}
		const TSharedPtr<FJsonObject>* Turf = nullptr;
		const TSharedPtr<FJsonObject>* Ortho = nullptr;
		if (Root->TryGetObjectField(TEXT("orthophoto"), Ortho) && (*Ortho)->HasField(TEXT("file")))
		{
			Out.OrthoMasksFile = (*Ortho)->GetStringField(TEXT("file"));
			Out.OrthoColourFile = (*Ortho)->GetStringField(TEXT("colour"));
			Out.OrthoWestM = (*Ortho)->GetNumberField(TEXT("west_m"));
			Out.OrthoSouthM = (*Ortho)->GetNumberField(TEXT("south_m"));
			Out.OrthoEastM = (*Ortho)->GetNumberField(TEXT("east_extent_m"));
			Out.OrthoNorthM = (*Ortho)->GetNumberField(TEXT("north_extent_m"));
			const TSharedPtr<FJsonObject>* Means = nullptr;
			if ((*Ortho)->TryGetObjectField(TEXT("mean_linear_rgb"), Means))
			{
				for (FLayer& Layer : Out.Layers)
				{
					const TArray<TSharedPtr<FJsonValue>>* Mean = nullptr;
					if ((*Means)->TryGetArrayField(Layer.Name.ToString(), Mean) && Mean->Num() == 3)
					{
						Layer.OrthoMean = FLinearColor(float((*Mean)[0]->AsNumber()), float((*Mean)[1]->AsNumber()), float((*Mean)[2]->AsNumber()));
					}
				}
			}
		}
		if (Root->TryGetObjectField(TEXT("turf"), Turf))
		{
			bool bValidControlHashes = false;
			const TSharedPtr<FJsonObject>* Growth = nullptr;
			if ((*Turf)->TryGetObjectField(TEXT("growth"), Growth))
			{
				(*Growth)->TryGetStringField(TEXT("file"), Out.Turf.GrowthFile);
				(*Growth)->TryGetStringField(TEXT("condition_file"), Out.Turf.ConditionFile);
				const TSharedPtr<FJsonObject>* Colour = nullptr;
				FString Format;
				if ((*Growth)->TryGetObjectField(TEXT("colour_condition"), Colour) &&
					(*Colour)->TryGetStringField(TEXT("format"), Format) && Format == TEXT("nearest-grass-colour-rg-v1"))
				{
					(*Colour)->TryGetStringField(TEXT("file"), Out.Turf.ColourConditionFile);
				}
				const TSharedPtr<FJsonObject>* Near = nullptr;
				if ((*Growth)->TryGetObjectField(TEXT("near_condition"), Near) &&
					(*Near)->TryGetStringField(TEXT("format"), Format) && Format == TEXT("nearest-grass-physical-rg-v1"))
				{
					(*Near)->TryGetStringField(TEXT("file"), Out.Turf.NearConditionFile);
				}
				double Pixels = 0;
				if ((*Growth)->TryGetNumberField(TEXT("pixels"), Pixels) && Pixels > 0 && Pixels <= MAX_int32 && double(int32(Pixels)) == Pixels)
					Out.Turf.ControlPixels = int32(Pixels);
				const TSharedPtr<FJsonObject>* Hashes = nullptr;
				if ((*Growth)->TryGetObjectField(TEXT("control_sha1"), Hashes))
				{
					bValidControlHashes = (*Hashes)->Values.Num() == 4;
					for (const auto& Entry : (*Hashes)->Values)
					{
						FString Hash;
						if (Entry.Value->TryGetString(Hash)) Out.Turf.ControlSha1.Add(FString(*Entry.Key), Hash);
						else bValidControlHashes = false;
					}
				}
			}
			const TSharedPtr<FJsonObject>* Calibration = nullptr;
			if ((*Turf)->TryGetObjectField(TEXT("field_calibration"), Calibration))
			{
				bool bValidControls = bValidControlHashes && Out.Turf.ControlPixels > 0;
				TSet<FString> ControlFiles;
				for (const FString& Name : {Out.Turf.GrowthFile, Out.Turf.ConditionFile, Out.Turf.ColourConditionFile, Out.Turf.NearConditionFile})
				{
					bValidControls &= !Name.IsEmpty() && !ControlFiles.Contains(Name) && Out.Turf.ControlSha1.Contains(Name);
					ControlFiles.Add(Name);
				}
				if (!bValidControls)
				{
					Error = TEXT("field calibration requires matching growth and condition controls; rebuild the pipeline");
					return false;
				}
				const auto Numbers = [](const TSharedPtr<FJsonObject>& Object, const TCHAR* Name, int32 Count, TArray<float>& Values)
				{
					const TArray<TSharedPtr<FJsonValue>>* Array = nullptr;
					if (!Object.IsValid() || !Object->TryGetArrayField(Name, Array) || Array->Num() != Count) return false;
					Values.Reset();
					for (const TSharedPtr<FJsonValue>& Value : *Array)
					{
						if (!Value.IsValid() || Value->Type != EJson::Number || !FMath::IsFinite(Value->AsNumber())) return false;
						Values.Add(float(Value->AsNumber()));
					}
					return true;
				};
				TArray<float> Values;
				const auto Colour = [&Values]() { return FLinearColor(Values[0], Values[1], Values[2]); };
				if (!Numbers(*Calibration, TEXT("soil"), 3, Values))
				{
					Error = TEXT("field calibration soil requires three finite numbers");
					return false;
				}
				const FLinearColor Soil = Colour();
				(*Calibration)->TryGetBoolField(TEXT("soil_candidate_is_bare_soil"), Out.Turf.bSoilCandidateIsBareSoil);
				const TSharedPtr<FJsonObject>* Surfaces = nullptr;
				if (!(*Calibration)->TryGetObjectField(TEXT("surfaces"), Surfaces))
				{
					Error = TEXT("field calibration requires surfaces");
					return false;
				}
				for (const TCHAR* Name : {TEXT("maintained"), TEXT("worn"), TEXT("edge")})
				{
					const TSharedPtr<FJsonObject>* Palette = nullptr;
					if (!(*Surfaces)->TryGetObjectField(Name, Palette))
					{
						Error = FString::Printf(TEXT("field calibration requires the %s surface"), Name);
						return false;
					}
					if (!Numbers(*Palette, TEXT("green"), 3, Values))
					{
						Error = FString::Printf(TEXT("field calibration %s green requires three finite numbers"), Name);
						return false;
					}
					Out.Turf.FieldGreen.Add(Colour());
					if (!Numbers(*Palette, TEXT("dry"), 3, Values))
					{
						Error = FString::Printf(TEXT("field calibration %s dry requires three finite numbers"), Name);
						return false;
					}
					Out.Turf.FieldDry.Add(Colour());
					if (!Numbers(*Palette, TEXT("mix"), 3, Values))
					{
						Error = FString::Printf(TEXT("field calibration %s mix requires three finite numbers"), Name);
						return false;
					}
					Out.Turf.FieldMix.Add(FVector3f(Values[0], Values[1], Values[2]));
					Out.Turf.FieldSoil = Soil;
				}
				if (!Numbers(*Calibration, TEXT("fade_cm"), 2, Values))
				{
					Error = TEXT("field calibration fade_cm requires two finite numbers");
					return false;
				}
				Out.Turf.CalibrationFadeStartCm = Values[0];
				Out.Turf.CalibrationFadeEndCm = Values[1];
				const TArray<TSharedPtr<FJsonValue>>& TuftSize = (*Calibration)->GetArrayField(TEXT("dry_tuft_diameter_m"));
				if (TuftSize.Num() != 2)
				{
					Error = TEXT("dry_tuft_diameter_m requires two ordered positive diameters");
					return false;
				}
				Out.Turf.DryTuftMinCm = float(TuftSize[0]->AsNumber() * 100);
				Out.Turf.DryTuftMaxCm = float(TuftSize[1]->AsNumber() * 100);
			}
			const TSharedPtr<FJsonObject>* Response = nullptr;
			if ((*Turf)->TryGetObjectField(TEXT("canopy_response"), Response))
			{
				Out.Turf.LawnRepeatCm = float((*Response)->GetNumberField(TEXT("lawn_repeat_cm")));
				Out.Turf.LawnPixelsPerM = (*Response)->GetIntegerField(TEXT("lawn_pixels_per_m"));
				Out.Turf.LawnLeavesPerM2 = (*Response)->GetIntegerField(TEXT("lawn_leaves_per_m2"));
				if (Out.Turf.LawnPixelsPerM <= 0 || Out.Turf.LawnLeavesPerM2 < 0 || !FMath::IsFinite(Out.Turf.LawnRepeatCm)
					|| FMath::RoundToInt(Out.Turf.LawnRepeatCm / 100 * Out.Turf.LawnPixelsPerM) <= 0)
				{
					Error = TEXT("canopy_response requires a positive lawn texture size and nonnegative leaf density");
					return false;
				}
				const TSharedPtr<FJsonValue> LeafShare = (*Response)->TryGetField(TEXT("lawn_palette_leaf_share"));
				if (LeafShare.IsValid())
				{
					if (LeafShare->Type != EJson::Number)
					{
						Error = TEXT("lawn_palette_leaf_share must be a number");
						return false;
					}
					const double Value = LeafShare->AsNumber();
					if (!FMath::IsFinite(Value) || Value < 0 || Value > 1)
					{
						Error = TEXT("lawn_palette_leaf_share must be finite and between zero and one");
						return false;
					}
					Out.Turf.LawnPaletteLeafShare = float(Value);
				}
				Out.Turf.DryHeightRatio = float((*Response)->GetNumberField(TEXT("dry_height_ratio")));
				Out.Turf.EdgeMowingHeightRatio = float((*Response)->GetNumberField(TEXT("edge_mowing_height_ratio")));
				if (!FMath::IsFinite(Out.Turf.DryHeightRatio) || Out.Turf.DryHeightRatio < 0 || Out.Turf.DryHeightRatio > 1
					|| !FMath::IsFinite(Out.Turf.EdgeMowingHeightRatio) || Out.Turf.EdgeMowingHeightRatio < 0 || Out.Turf.EdgeMowingHeightRatio > 1)
				{
					Error = TEXT("canopy height ratios must be finite and between zero and one");
					return false;
				}
				const TArray<TSharedPtr<FJsonValue>>* ViewSines = nullptr;
				if ((*Response)->TryGetArrayField(TEXT("grazing_view_sine_range"), ViewSines))
				{
					if (ViewSines->Num() != 2 || (*ViewSines)[0]->Type != EJson::Number || (*ViewSines)[1]->Type != EJson::Number)
					{
						Error = TEXT("grazing_view_sine_range requires two numeric sines");
						return false;
					}
					Out.Turf.GrazingViewSineStart = float((*ViewSines)[0]->AsNumber());
					Out.Turf.GrazingViewSineEnd = float((*ViewSines)[1]->AsNumber());
					if (!FMath::IsFinite(Out.Turf.GrazingViewSineStart) || !FMath::IsFinite(Out.Turf.GrazingViewSineEnd)
						|| Out.Turf.GrazingViewSineStart < 0 || Out.Turf.GrazingViewSineEnd <= Out.Turf.GrazingViewSineStart || Out.Turf.GrazingViewSineEnd > 1)
					{
						Error = TEXT("grazing_view_sine_range requires 0 <= start < end <= 1");
						return false;
					}
				}
			}
			if (!Out.Turf.FieldGreen.IsEmpty())
			{
				if (!FMath::IsFinite(Out.Turf.DryTuftMinCm) || !FMath::IsFinite(Out.Turf.DryTuftMaxCm) || !FMath::IsFinite(Out.Turf.LawnRepeatCm)
					|| Out.Turf.DryTuftMinCm <= 0 || Out.Turf.DryTuftMaxCm < Out.Turf.DryTuftMinCm || Out.Turf.DryTuftMaxCm > Out.Turf.LawnRepeatCm)
				{
					Error = TEXT("dry tuft diameters must be finite, positive, ordered, and fit within the lawn repeat");
					return false;
				}
			}
			Out.Turf.RootShade = float((*Turf)->GetNumberField(TEXT("root_shade")));
			Out.Turf.TipShade = float((*Turf)->GetNumberField(TEXT("tip_shade")));
			for (const TSharedPtr<FJsonValue>& Value : (*Turf)->GetArrayField(TEXT("varieties")))
			{
				const TSharedPtr<FJsonObject> Item = Value->AsObject();
				FTuftVariety& Variety = Out.Turf.Varieties.AddDefaulted_GetRef();
				Variety.Name = FName(*Item->GetStringField(TEXT("name")));
				Variety.Blades = Item->GetIntegerField(TEXT("blades"));
				Variety.RadiusCm = float(Item->GetNumberField(TEXT("radius_cm")));
				Variety.HeightMinCm = float(Item->GetArrayField(TEXT("height_cm"))[0]->AsNumber());
				Variety.HeightMaxCm = float(Item->GetArrayField(TEXT("height_cm"))[1]->AsNumber());
				Variety.WidthMinCm = float(Item->GetArrayField(TEXT("blade_width_cm"))[0]->AsNumber());
				Variety.WidthMaxCm = float(Item->GetArrayField(TEXT("blade_width_cm"))[1]->AsNumber());
				Variety.DensityPer100M2 = float(Item->GetNumberField(TEXT("density_per_100m2")));
				Variety.ScaleMin = float(Item->GetArrayField(TEXT("scale"))[0]->AsNumber());
				Variety.ScaleMax = float(Item->GetArrayField(TEXT("scale"))[1]->AsNumber());
				Variety.AppearFromCm = float(Item->GetArrayField(TEXT("appear_cm"))[0]->AsNumber());
				Variety.AppearFullCm = float(Item->GetArrayField(TEXT("appear_cm"))[1]->AsNumber());
				Variety.StartCullCm = Item->GetIntegerField(TEXT("start_cull_cm"));
				Variety.EndCullCm = Item->GetIntegerField(TEXT("end_cull_cm"));
				Variety.bCastsShadow = Item->GetBoolField(TEXT("casts_shadow"));
				if (Variety.Name == FName(TEXT("near")))
				{
					const double PlacementPadUv = (Out.Tile.Scale.X + double(Variety.RadiusCm) * Variety.ScaleMax) / Out.TileSizeCm;
					if (Variety.Blades <= 0 || Variety.StartCullCm < 0 || Variety.EndCullCm <= Variety.StartCullCm
						|| !FMath::IsFinite(Variety.RadiusCm) || Variety.RadiusCm < 0
						|| !FMath::IsFinite(Variety.ScaleMin) || Variety.ScaleMin <= 0
						|| !FMath::IsFinite(Variety.ScaleMax) || Variety.ScaleMax < Variety.ScaleMin
						|| !FMath::IsFinite(Variety.HeightMinCm) || Variety.HeightMinCm <= 0 || !FMath::IsFinite(Variety.HeightMaxCm) || Variety.HeightMaxCm < Variety.HeightMinCm
						|| !FMath::IsFinite(Variety.WidthMinCm) || Variety.WidthMinCm <= 0 || !FMath::IsFinite(Variety.WidthMaxCm) || Variety.WidthMaxCm < Variety.WidthMinCm
						|| !FMath::IsFinite(PlacementPadUv) || PlacementPadUv <= 0)
					{
						Error = TEXT("near blades and dimensions must be finite and positive, with ordered cull distances, nonnegative radius and finite placement padding");
						return false;
					}
				}
				if (Item->HasField(TEXT("blade_shape")))
				{
					const TSharedPtr<FJsonObject>* Shape = nullptr;
					if (Variety.Name != FName(TEXT("near")) || !Item->TryGetObjectField(TEXT("blade_shape"), Shape)
						|| (*Shape)->GetStringField(TEXT("kind")) != TEXT("bent"))
					{
						Error = TEXT("blade_shape requires the near variety and kind bent");
						return false;
					}
					FBentBladeShape Bent;
					const auto Range = [&](const TCHAR* Key, FVector2f& OutRange, double Maximum, bool bZeroAllowed)
					{
						const TArray<TSharedPtr<FJsonValue>>* Values = nullptr;
						if (!(*Shape)->TryGetArrayField(Key, Values) || Values->Num() != 2
							|| (*Values)[0]->Type != EJson::Number || (*Values)[1]->Type != EJson::Number) return false;
						const double MinimumValue = (*Values)[0]->AsNumber(), MaximumValue = (*Values)[1]->AsNumber();
						if (!FMath::IsFinite(MinimumValue) || !FMath::IsFinite(MaximumValue)
							|| (bZeroAllowed ? MinimumValue < 0 : MinimumValue <= 0) || MaximumValue < MinimumValue || MaximumValue > Maximum) return false;
						OutRange = FVector2f(float(MinimumValue), float(MaximumValue));
						return FMath::IsFinite(OutRange.X) && FMath::IsFinite(OutRange.Y) && (bZeroAllowed || OutRange.X > 0);
					};
					if (!Range(TEXT("peak_height_factor"), Bent.PeakHeightFactor, 1, false)
						|| !Range(TEXT("span_height_ratio"), Bent.SpanHeightRatio, 3, false)
						|| !Range(TEXT("arch"), Bent.Arch, 2, true)
						|| (double(Variety.RadiusCm) + 10 * double(Variety.HeightMaxCm) + Variety.WidthMaxCm + 10) * FMath::Max(1.f, Variety.ScaleMax) > Out.TileSizeCm)
					{
						Error = TEXT("bent blade ranges must be finite and ordered, with peak factors in (0,1], span ratios in (0,3], arch in [0,2], and positive tuft dimensions fitting the tile");
						return false;
					}
					if ((*Shape)->HasField(TEXT("tip_twist_magnitude_deg")) || (*Shape)->HasField(TEXT("cup_depth_half_width")))
					{
						FNearSectionPrior Section;
						FVector2f TwistDeg;
						if (!Range(TEXT("tip_twist_magnitude_deg"), TwistDeg, 90, true)
								|| !Range(TEXT("cup_depth_half_width"), Section.CupDepthHalfWidth, 0.4, true))
						{
							Error = TEXT("near section requires both finite ordered ranges: tip_twist_magnitude_deg in [0,90] and cup_depth_half_width in [0,0.4]");
							return false;
						}
						Section.TipTwistMagnitudeRad = FVector2f(FMath::DegreesToRadians(TwistDeg.X), FMath::DegreesToRadians(TwistDeg.Y));
						Bent.Section = Section;
					}
					Variety.BentShape = Bent;
				}
			}
		}
		const TSharedPtr<FJsonObject>* Trees = nullptr;
		if (Root->TryGetObjectField(TEXT("trees"), Trees))
		{
			Out.TreesFile = (*Trees)->GetStringField(TEXT("file"));
		}
		const TSharedPtr<FJsonObject>* Streetscape = nullptr;
		if (Root->TryGetObjectField(TEXT("streetscape"), Streetscape))
		{
			if (!(*Streetscape)->TryGetStringField(TEXT("grass_mask"), Out.StreetscapeMaskFile) || Out.StreetscapeMaskFile != TEXT("streetscape_grass.png"))
			{
				Error = TEXT("streetscape grass_mask must be the exporter's streetscape_grass.png");
				return false;
			}
		}
		const TSharedPtr<FJsonObject>* Buildings = nullptr;
		if (Root->TryGetObjectField(TEXT("buildings"), Buildings))
		{
			Out.BuildingsFile = (*Buildings)->GetStringField(TEXT("file"));
			Out.WallAlbedo = float((*Buildings)->GetNumberField(TEXT("wall_albedo")));
			Out.RoofRoughness = float((*Buildings)->GetNumberField(TEXT("roof_roughness")));
		}
		Out.AlbedoScale = float((*Albedo)->GetNumberField(TEXT("scale")));
		Out.Lighting.GridAzimuthDeg = (*Light)->GetNumberField(TEXT("grid_azimuth_deg"));
		Out.Lighting.ElevationDeg = (*Light)->GetNumberField(TEXT("elevation_deg"));
		Out.Lighting.SunLux = (*Light)->GetNumberField(TEXT("sun_lux"));
		Out.Lighting.ExposureEv100 = (*Light)->GetNumberField(TEXT("exposure_ev100"));
		return true;
	}

	bool DecodeImageBytes(const TArray64<uint8>& Compressed, ERGBFormat Format, int32 BitDepth, TArray64<uint8>& Raw, int32& Width, int32& Height, EImageFormat Container)
	{
		IImageWrapperModule& Module = FModuleManager::LoadModuleChecked<IImageWrapperModule>(TEXT("ImageWrapper"));
		const TSharedPtr<IImageWrapper> Wrapper = Module.CreateImageWrapper(Container);
		if (!Wrapper || !Wrapper->SetCompressed(Compressed.GetData(), Compressed.Num()) || !Wrapper->GetRaw(Format, BitDepth, Raw))
		{
			return false;
		}
		Width = Wrapper->GetWidth();
		Height = Wrapper->GetHeight();
		return true;
	}

	bool DecodePng(const FString& Path, ERGBFormat Format, int32 BitDepth, TArray64<uint8>& Raw, int32& Width, int32& Height, EImageFormat Container = EImageFormat::PNG)
	{
		TArray64<uint8> Compressed;
		return FFileHelper::LoadFileToArray(Compressed, *Path) && DecodeImageBytes(Compressed, Format, BitDepth, Raw, Width, Height, Container);
	}

	/**
	 * Read each class's scanned material from the directory fetch-materials.ps1 filled: four JPEG maps, and the
	 * size of ground one repeat covers from materials.json. The normal map is OpenGL style and the engine reads
	 * DirectX style, so its green channel is flipped. Also measures the scan's mean colour in linear light, which
	 * the material divides out so the scan adds structure and never shifts the colour the evidence set.
	 */
	bool LoadScans(const FString& Directory, TArray<FLayer>& Layers, FString& Error)
	{
		FString Text;
		TSharedPtr<FJsonObject> Root;
		if (Directory.IsEmpty() || !FFileHelper::LoadFileToString(Text, *(Directory / TEXT("materials.json"))) || !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root)
		{
			Error = TEXT("pass -EnvGenMaterials=<directory filled by fetch-materials.ps1>");
			return false;
		}
		const TSharedPtr<FJsonObject>* Classes = nullptr;
		if (!Root->TryGetObjectField(TEXT("classes"), Classes))
		{
			Error = TEXT("materials.json has no classes");
			return false;
		}
		for (FLayer& Layer : Layers)
		{
			const TSharedPtr<FJsonObject>* Entry = nullptr;
			if (!(*Classes)->TryGetObjectField(Layer.Name.ToString(), Entry))
			{
				Error = FString::Printf(TEXT("materials.json has no scan for class '%s'"), *Layer.Name.ToString());
				return false;
			}
			FScan& Scan = Layer.Scan;
			Scan.SizeCm = (*Entry)->GetNumberField(TEXT("size_cm"));
			int32 W = 0, H = 0, W2 = 0, H2 = 0, W3 = 0, H3 = 0, W4 = 0, H4 = 0;
			const FString Stem = Directory / Layer.Name.ToString() + TEXT("_");
			if (!DecodePng(Stem + TEXT("base_colour.jpg"), ERGBFormat::BGRA, 8, Scan.Colour, W, H, EImageFormat::JPEG) ||
				!DecodePng(Stem + TEXT("normal.jpg"), ERGBFormat::BGRA, 8, Scan.Normal, W2, H2, EImageFormat::JPEG) ||
				!DecodePng(Stem + TEXT("roughness.jpg"), ERGBFormat::Gray, 8, Scan.Rough, W3, H3, EImageFormat::JPEG) ||
				!DecodePng(Stem + TEXT("height.jpg"), ERGBFormat::Gray, 8, Scan.Relief, W4, H4, EImageFormat::JPEG))
			{
				Error = FString::Printf(TEXT("cannot decode the scan maps for '%s' in %s"), *Layer.Name.ToString(), *Directory);
				return false;
			}
			if (W != W2 || H != H2 || W != W3 || H != H3 || W != W4 || H != H4)
			{
				Error = FString::Printf(TEXT("the maps of '%s' differ in size"), *Layer.Name.ToString());
				return false;
			}
			Scan.Width = W;
			Scan.Height = H;
			FVector Sum = FVector::ZeroVector;
			const int64 Pixels = int64(W) * H;
			for (int64 Pixel = 0; Pixel < Pixels; ++Pixel)
			{
				Sum += FVector(FLinearColor(FColor(Scan.Colour[Pixel * 4 + 2], Scan.Colour[Pixel * 4 + 1], Scan.Colour[Pixel * 4])));
				Scan.Normal[Pixel * 4 + 1] = 255 - Scan.Normal[Pixel * 4 + 1];
			}
			Sum /= double(Pixels);
			Scan.MeanColour = FLinearColor(float(Sum.X), float(Sum.Y), float(Sum.Z));
		}
		return true;
	}

	template <typename T>
	T* NewAsset(const FString& Name, TArray<UPackage*>& Packages)
	{
		UPackage* Package = CreatePackage(*(FString(GeneratedPath) / Name));
		T* Asset = NewObject<T>(Package, *Name, RF_Public | RF_Standalone);
		FAssetRegistryModule::AssetCreated(Asset);
		Package->MarkPackageDirty();
		Packages.Add(Package);
		return Asset;
	}

	UTexture2D* MakeTexture(const FString& Name, int32 Width, int32 Height, ETextureSourceFormat Format, const uint8* Pixels, bool bSrgb, TArray<UPackage*>& Packages,
		TextureCompressionSettings Compression = TC_MAX, bool bVirtual = false, FColor VirtualPadding = FColor::Black)
	{
		UTexture2D* Texture = NewAsset<UTexture2D>(Name, Packages);
		Texture->Source.Init(Width, Height, 1, 1, Format, Pixels);
		Texture->SRGB = bSrgb;
		Texture->CompressionSettings = Compression != TC_MAX ? Compression : (Format == TSF_G8 ? TC_Grayscale : TC_Default);
		Texture->LODGroup = TEXTUREGROUP_World;
		Texture->VirtualTextureStreaming = bVirtual;
		if (bVirtual)
		{
			Texture->PowerOfTwoMode = ETexturePowerOfTwoSetting::PadToPowerOfTwo;
			Texture->PaddingColor = VirtualPadding;
			Texture->bPadWithBorderColor = false;
			Texture->AddressX = TA_Clamp;
			Texture->AddressY = TA_Clamp;
		}
		Texture->PostEditChange();
		if (bVirtual)
		{
			UE_LOG(LogEnvGen, Display, TEXT("%s: virtual=%d, source=%dx%d, padding=%d"), *Name, Texture->VirtualTextureStreaming, Width, Height, int32(Texture->PowerOfTwoMode));
		}
		return Texture;
	}

	UTexture2D* MakeRootBoundary(UTexture2D* Masks, UTexture2D* Colour, TArray<UPackage*>& Packages)
	{
		const int32 Width = int32(Masks->Source.GetSizeX()), Height = int32(Masks->Source.GetSizeY());
		const int32 ColourWidth = int32(Colour->Source.GetSizeX()), ColourHeight = int32(Colour->Source.GetSizeY());
		const int32 SampleWidth = FMath::Max(Width, ColourWidth), SampleHeight = FMath::Max(Height, ColourHeight);
		const int32 OutWidth = FMath::Min(SampleWidth, 4096), OutHeight = FMath::Min(SampleHeight, 4096);
		const uint8* MaskBytes = Masks->Source.LockMipReadOnly(0, 0, 0);
		const uint8* ColourBytes = Colour->Source.LockMipReadOnly(0, 0, 0);
		TArray<FColor> Pixels;
		Pixels.SetNumUninitialized(OutWidth * OutHeight);
		for (int32 Y = 0; Y < OutHeight; ++Y)
		{
			for (int32 X = 0; X < OutWidth; ++X)
			{
				FVector4f Sum(0, 0, 0, 0);
				int32 Count = 0;
				const int32 X0 = X * SampleWidth / OutWidth, X1 = (X + 1) * SampleWidth / OutWidth;
				const int32 Y0 = Y * SampleHeight / OutHeight, Y1 = (Y + 1) * SampleHeight / OutHeight;
				for (int32 Sy = Y0; Sy < Y1; ++Sy)
				{
					for (int32 Sx = X0; Sx < X1; ++Sx)
					{
						const int64 Index = (int64(Sy * Height / SampleHeight) * Width + Sx * Width / SampleWidth) * 4;
						const int64 ColourIndex = (int64(Sy * ColourHeight / SampleHeight) * ColourWidth + Sx * ColourWidth / SampleWidth) * 4;
						const float Coverage = FMath::Min((MaskBytes[Index] + MaskBytes[Index + 1] + MaskBytes[Index + 2]) / 255.f, 1.f);
						const float Influence = FMath::Min(Coverage, ColourBytes[ColourIndex + 3] / 255.f);
						const float Scale = Influence / (Coverage + 0.0001f) / 255.f;
						Sum += FVector4f(MaskBytes[Index + 2] * Scale, MaskBytes[Index + 1] * Scale, MaskBytes[Index] * Scale, 1 - Influence);
						++Count;
					}
				}
				Sum /= float(Count);
				Pixels[Y * OutWidth + X] = FColor(uint8(FMath::RoundToInt(Sum.X * 255)), uint8(FMath::RoundToInt(Sum.Y * 255)), uint8(FMath::RoundToInt(Sum.Z * 255)), uint8(FMath::RoundToInt(Sum.W * 255)));
			}
		}
		Colour->Source.UnlockMip(0, 0, 0);
		Masks->Source.UnlockMip(0, 0, 0);
		UTexture2D* Result = MakeTexture(TEXT("T_TurfRootBoundary"), OutWidth, OutHeight, TSF_BGRA8, reinterpret_cast<const uint8*>(Pixels.GetData()), false, Packages, TC_VectorDisplacementmap);
		Result->NeverStream = true;
		Result->MipGenSettings = TMGS_NoMipmaps;
		Result->AddressX = TA_Clamp;
		Result->AddressY = TA_Clamp;
		Result->PostEditChange();
		return Result;
	}

	/** Tileable grey noise: a few octaves of value noise on a lattice that wraps at the texture edge. */
	TArray<uint8> DetailNoise(int32 FirstPeriod = 4)
	{
		const auto Lattice = [](int32 X, int32 Y, int32 Period, int32 Octave)
		{
			const uint32 Hash = HashCombine(HashCombine(GetTypeHash(((X % Period) + Period) % Period), GetTypeHash(((Y % Period) + Period) % Period)), GetTypeHash(Octave));
			return (Hash & 0xffff) / 65535.f;
		};
		TArray<uint8> Pixels;
		Pixels.SetNumUninitialized(DetailPixels * DetailPixels);
		for (int32 Y = 0; Y < DetailPixels; ++Y)
		{
			for (int32 X = 0; X < DetailPixels; ++X)
			{
				float Value = 0, Weight = 0;
				for (int32 Octave = 0; Octave < 5; ++Octave)
				{
					const int32 Period = FirstPeriod << Octave;
					const float Fx = float(X) * Period / DetailPixels, Fy = float(Y) * Period / DetailPixels;
					const int32 X0 = FMath::FloorToInt32(Fx), Y0 = FMath::FloorToInt32(Fy);
					const float Tx = FMath::SmoothStep(0.f, 1.f, Fx - X0), Ty = FMath::SmoothStep(0.f, 1.f, Fy - Y0);
					const float Sample = FMath::Lerp(
						FMath::Lerp(Lattice(X0, Y0, Period, Octave), Lattice(X0 + 1, Y0, Period, Octave), Tx),
						FMath::Lerp(Lattice(X0, Y0 + 1, Period, Octave), Lattice(X0 + 1, Y0 + 1, Period, Octave), Tx), Ty);
					const float Amplitude = 1.f / (1 + Octave);
					Value += Sample * Amplitude;
					Weight += Amplitude;
				}
				Pixels[Y * DetailPixels + X] = uint8(FMath::Clamp(Value / Weight, 0.f, 1.f) * 255);
			}
		}
		return Pixels;
	}

	template <typename T>
	T* Node(UMaterial* Material, int32 X, int32 Y)
	{
		return Cast<T>(UMaterialEditingLibrary::CreateMaterialExpression(Material, T::StaticClass(), X, Y));
	}

	UMaterialExpression* PaddedUv(UMaterial* Material, UMaterialExpression* Uv, UTexture2D* Texture, int32 Y)
	{
		if (Texture->PowerOfTwoMode != ETexturePowerOfTwoSetting::PadToPowerOfTwo)
		{
			return Uv;
		}
		UMaterialExpressionCustom* Scaled = Node<UMaterialExpressionCustom>(Material, -850, Y);
		Scaled->OutputType = CMOT_Float2;
		Scaled->Inputs.Empty();
		FCustomInput& Input = Scaled->Inputs.AddDefaulted_GetRef();
		Input.InputName = TEXT("UV");
		Input.Input.Connect(0, Uv);
		const uint32 Width = uint32(Texture->Source.GetSizeX()), Height = uint32(Texture->Source.GetSizeY());
		Scaled->Code = FString::Printf(TEXT("return UV * float2(%.9f,%.9f);"),
			double(Width) / FMath::RoundUpToPowerOfTwo(Width), double(Height) / FMath::RoundUpToPowerOfTwo(Height));
		return Scaled;
	}

	UMaterialExpressionTextureSample* Sample(UMaterial* Material, UTexture2D* Texture, float QuadsPerRepeat, EMaterialSamplerType Sampler, int32 Y, float TurnDegrees = 0)
	{
		// LandscapeLayerCoords divides the vertex index by MappingScale, so one repeat spans MappingScale quads.
		UMaterialExpressionLandscapeLayerCoords* Coords = Node<UMaterialExpressionLandscapeLayerCoords>(Material, -1100, Y);
		Coords->MappingScale = QuadsPerRepeat;
		Coords->MappingRotation = TurnDegrees;
		UMaterialExpressionTextureSample* Out = Node<UMaterialExpressionTextureSample>(Material, -800, Y);
		Out->Texture = Texture;
		Out->SamplerType = Sampler;
		// One sampler for every texture: a material may bind only 16, and this one has several per class.
		Out->SamplerSource = SSM_Wrap_WorldGroupSettings;
		Out->Coordinates.Connect(0, Coords);
		return Out;
	}

	UMaterialExpression* BombColour(UMaterial* Material, UTexture2D* Texture, float Repeat, UMaterialExpression* Position, UMaterialExpression* Eye, int32 Y)
	{
		UMaterialExpressionLandscapeLayerCoords* Uv = Node<UMaterialExpressionLandscapeLayerCoords>(Material, -1400, Y);
		Uv->MappingScale = Repeat;
		UMaterialExpressionTextureObject* Scan = Node<UMaterialExpressionTextureObject>(Material, -1400, Y + 100);
		Scan->Texture = Texture;
		UMaterialExpressionCustom* Bomb = Node<UMaterialExpressionCustom>(Material, -1000, Y);
		Bomb->OutputType = CMOT_Float3;
		Bomb->Inputs.Empty();
		FCustomInput& Coordinates = Bomb->Inputs.AddDefaulted_GetRef();
		Coordinates.InputName = TEXT("UV");
		Coordinates.Input.Connect(0, Uv);
		FCustomInput& Image = Bomb->Inputs.AddDefaulted_GetRef();
		Image.InputName = TEXT("Scan");
		Image.Input.Connect(0, Scan);
		FCustomInput& Here = Bomb->Inputs.AddDefaulted_GetRef();
		Here.InputName = TEXT("Here");
		Here.Input.Connect(0, Position);
		FCustomInput& Camera = Bomb->Inputs.AddDefaulted_GetRef();
		Camera.InputName = TEXT("Eye");
		Camera.Input.Connect(0, Eye);
		// Close colour stays registered with the scan normal and relief. Offset cells hide distant repeats.
		Bomb->Code = TEXT(R"(
float2 dx=ddx(UV), dy=ddy(UV);
float blend=smoothstep(1500,3000,distance(Here,Eye));
[branch] if(blend<=0) return Texture2DSampleGrad(Scan,ScanSampler,UV,dx,dy).rgb;
float2 skew = float2(UV.x + UV.y*0.57735027, UV.y*1.15470054);
float2 cell = floor(skew), f = frac(skew);
float2 a, b, c; float3 w;
if(f.x+f.y < 1) { a=cell; b=cell+float2(1,0); c=cell+float2(0,1); w=float3(1-f.x-f.y,f.x,f.y); }
else { a=cell+1; b=cell+float2(0,1); c=cell+float2(1,0); w=float3(f.x+f.y-1,1-f.x,1-f.y); }
float2 ha=frac(sin(float2(dot(a,float2(127.1,311.7)),dot(a,float2(269.5,183.3))))*43758.5453);
float2 hb=frac(sin(float2(dot(b,float2(127.1,311.7)),dot(b,float2(269.5,183.3))))*43758.5453);
float2 hc=frac(sin(float2(dot(c,float2(127.1,311.7)),dot(c,float2(269.5,183.3))))*43758.5453);
w *= w; w *= w; w /= max(dot(w,1),0.00001);
float3 varied=Texture2DSampleGrad(Scan,ScanSampler,UV+ha,dx,dy).rgb*w.x
     + Texture2DSampleGrad(Scan,ScanSampler,UV+hb,dx,dy).rgb*w.y
     + Texture2DSampleGrad(Scan,ScanSampler,UV+hc,dx,dy).rgb*w.z;
[branch] if(blend>=1) return varied;
return lerp(Texture2DSampleGrad(Scan,ScanSampler,UV,dx,dy).rgb,varied,blend);
)");
		return Bomb;
	}

	/** The compile errors of a material, logged; the level build fails on any, because a material that does not compile draws nothing. */
	int32 CompileErrors(UMaterial* Material)
	{
		int32 Count = 0;
		if (const FMaterialResource* Resource = Material->GetMaterialResource(GMaxRHIShaderPlatform))
		{
			for (const FString& Error : Resource->GetCompileErrors())
			{
				UE_LOG(LogEnvGen, Error, TEXT("%s does not compile: %s"), *Material->GetName(), *Error);
				++Count;
			}
		}
		return Count;
	}


	struct FLawnTextures
	{
		TArray<UTexture2D*> Surfaces;
		TArray<FLinearColor> Means, BaseColours;
		UTexture2D* DeadMasks = nullptr;
		UTexture2D* ColourControls = nullptr;
		float RepeatCm = 100;
		UTexture2D* Normal = nullptr;
	};

	FLawnTextures MakeLawnTextures(const FTurf& Turf, UTexture2D* ColourControls, TArray<UPackage*>& Packages)
	{
		FLawnTextures Result;
		Result.ColourControls = ColourControls;
		if (Turf.FieldGreen.IsEmpty()) return Result;
		Result.RepeatCm = Turf.LawnRepeatCm;
		const int32 Pixels = FMath::RoundToInt(Turf.LawnRepeatCm / 100 * Turf.LawnPixelsPerM);
		TArray<FColor> Leaves;
		Leaves.Init(FColor(90, 128, 255), Pixels * Pixels);
		FRandomStream Random(71);
		const int32 LeafCount = FMath::RoundToInt(FMath::Square(Turf.LawnRepeatCm / 100) * Turf.LawnLeavesPerM2);
		for (int32 Blade = 0; Blade < LeafCount; ++Blade)
		{
			const FVector2f Root(Random.FRand() * Pixels, Random.FRand() * Pixels);
			const float Angle = Random.FRand() * 2 * PI;
			const FVector2f Along(FMath::Cos(Angle), FMath::Sin(Angle)), Across(-Along.Y, Along.X);
			const float Length = Random.FRandRange(15, 40), Width = Random.FRandRange(0.7f, 1.5f);
			const float Curve = Random.FRandRange(-7, 7);
			const uint8 Palette = uint8(Random.RandRange(0, 255)), Soil = uint8(Random.RandRange(0, 255));
			for (int32 Step = 0; Step <= FMath::CeilToInt(Length); ++Step)
			{
				const float T = FMath::Min(Step / Length, 1.f);
				const FVector2f Centre = Root + Along * (Length * T) + Across * (Curve * T * T);
				const int32 Radius = FMath::CeilToInt(Width * (1 - T));
				for (int32 Dy = -Radius; Dy <= Radius; ++Dy)
				{
					for (int32 Dx = -Radius; Dx <= Radius; ++Dx)
					{
						if (Dx * Dx + Dy * Dy > FMath::Square(Width * (1 - T) + 0.5f)) continue;
						const int32 X = (FMath::FloorToInt(Centre.X) + Dx + Pixels) % Pixels;
						const int32 Y = (FMath::FloorToInt(Centre.Y) + Dy + Pixels) % Pixels;
						Leaves[Y * Pixels + X] = FColor(uint8(100 + 135 * FMath::Sin(T * PI)), Palette, Soil);
					}
				}
			}
		}
		TArray<float> PaletteValues;
		PaletteValues.Init(0, Leaves.Num());
		TArray<uint8> SpatialValues;
		SpatialValues.SetNumUninitialized(Leaves.Num());
		int64 SpatialHistogram[256] = {};
		const double TuftDiameter = FMath::Sqrt(double(Turf.DryTuftMinCm) * Turf.DryTuftMaxCm);
		const int32 FirstPeriod = TuftDiameter > 0
			? FMath::RoundToInt(FMath::Clamp(double(Turf.LawnRepeatCm) / TuftDiameter, 1.0, double(DetailPixels / 16))) : 4;
		const TArray<uint8> PaletteNoise = DetailNoise(FirstPeriod);
		for (int32 Y = 0; Y < Pixels; ++Y)
		{
			for (int32 X = 0; X < Pixels; ++X)
			{
				const float Fx = (X + 0.5f) * DetailPixels / Pixels - 0.5f, Fy = (Y + 0.5f) * DetailPixels / Pixels - 0.5f;
				const int32 X0 = FMath::FloorToInt(Fx), Y0 = FMath::FloorToInt(Fy);
				const auto At = [&](int32 Sx, int32 Sy)
				{
					return PaletteNoise[((Sy + DetailPixels) % DetailPixels) * DetailPixels + (Sx + DetailPixels) % DetailPixels] / 255.f;
				};
				PaletteValues[Y * Pixels + X] = FMath::Lerp(FMath::Lerp(At(X0, Y0), At(X0 + 1, Y0), Fx - X0),
					FMath::Lerp(At(X0, Y0 + 1), At(X0 + 1, Y0 + 1), Fx - X0), Fy - Y0);
				const uint8 Spatial = uint8(FMath::RoundToInt(PaletteValues[Y * Pixels + X] * 255));
				SpatialValues[Y * Pixels + X] = Spatial;
				++SpatialHistogram[Spatial];
			}
		}
		uint8 SpatialQuartiles[3] = {};
		int64 Cumulative = 0;
		int32 Quantile = 0;
		for (int32 Bin = 0; Bin < 256; ++Bin)
		{
			Cumulative += SpatialHistogram[Bin];
			while (Quantile < 3 && Cumulative * 4 >= int64(Leaves.Num()) * (Quantile + 1)) SpatialQuartiles[Quantile++] = uint8(Bin);
		}
		TArray<uint32> PaletteTies;
		TArray<int32> PaletteOrder;
		PaletteTies.Reserve(Leaves.Num());
		PaletteOrder.Reserve(Leaves.Num());
		const float LeafWeight = Turf.LawnPaletteLeafShare.IsSet() ? Turf.LawnPaletteLeafShare.GetValue() / 1.1f : 0.5f;
		const float SpatialWeight = Turf.LawnPaletteLeafShare.IsSet() ? 1 - Turf.LawnPaletteLeafShare.GetValue() : 1.f;
		for (int32 Index = 0; Index < Leaves.Num(); ++Index)
		{
			uint32 Tie = uint32(Index) + 71u;
			Tie = (Tie ^ (Tie >> 16)) * 0x7feb352du;
			Tie = (Tie ^ (Tie >> 15)) * 0x846ca68bu;
			Tie ^= Tie >> 16;
			PaletteValues[Index] *= SpatialWeight;
			PaletteValues[Index] += Leaves[Index].G * (LeafWeight / 255) + Leaves[Index].B * (0.1f * LeafWeight / 255);
			PaletteTies.Add(Tie);
			PaletteOrder.Add(Index);
		}
		PaletteOrder.Sort([&](int32 A, int32 B)
		{
			return PaletteValues[A] == PaletteValues[B] ? PaletteTies[A] < PaletteTies[B] : PaletteValues[A] < PaletteValues[B];
		});
		TArray<float> PaletteRank;
		PaletteRank.SetNumUninitialized(Leaves.Num());
		for (int32 Rank = 0; Rank < PaletteOrder.Num(); ++Rank) PaletteRank[PaletteOrder[Rank]] = (Rank + 0.5f) / PaletteOrder.Num();
		TArray<FColor> Normals;
		Normals.SetNumUninitialized(Pixels * Pixels);
		for (int32 Y = 0; Y < Pixels; ++Y)
		{
			for (int32 X = 0; X < Pixels; ++X)
			{
				const float Dx = (float(Leaves[Y * Pixels + (X + 1) % Pixels].R) - Leaves[Y * Pixels + (X + Pixels - 1) % Pixels].R) / 255.f;
				const float Dy = (float(Leaves[((Y + 1) % Pixels) * Pixels + X].R) - Leaves[((Y + Pixels - 1) % Pixels) * Pixels + X].R) / 255.f;
				const FVector3f N = FVector3f(-Dx * 0.6f, -Dy * 0.6f, 1).GetSafeNormal();
				Normals[Y * Pixels + X] = FColor(uint8((N.X * 0.5f + 0.5f) * 255), uint8((N.Y * 0.5f + 0.5f) * 255), uint8((N.Z * 0.5f + 0.5f) * 255));
			}
		}
		for (int32 Surface = 0; Surface < Turf.FieldGreen.Num(); ++Surface)
		{
			TArray<FColor> Colours;
			Colours.Reserve(Leaves.Num());
			const FVector3f Mix = Turf.FieldMix[Surface];
			const FLinearColor BaseColour = Turf.bSoilCandidateIsBareSoil ? Turf.FieldSoil : Turf.FieldDry[Surface] * Turf.RootShade;
			Result.BaseColours.Add(BaseColour);
			FVector Mean(0);
			int64 SpatialTotals[4] = {}, SpatialGreen[4] = {};
			for (int32 Index = 0; Index < Leaves.Num(); ++Index)
			{
				const FColor& Leaf = Leaves[Index];
				const float Rank = PaletteRank[Index];
				const uint8 Spatial = SpatialValues[Index];
				const int32 Bucket = int32(Spatial > SpatialQuartiles[0]) + int32(Spatial > SpatialQuartiles[1]) + int32(Spatial > SpatialQuartiles[2]);
				++SpatialTotals[Bucket];
				if (Rank < Mix.X) ++SpatialGreen[Bucket];
				const FLinearColor Colour = Rank < Mix.X ? Turf.FieldGreen[Surface]
					: Rank < Mix.X + Mix.Y ? Turf.FieldDry[Surface] : BaseColour;
				const float Shade = 0.7f + Leaf.R / 255.f * 0.5f;
				FColor Packed = (Colour * Shade).ToFColorSRGB();
				// Alpha carries the shaded base contribution so upright blades retain dry vegetation colour.
				Packed.A = Rank >= Mix.X + Mix.Y ? uint8(Shade / 1.2f * 255) : 0;
				const FLinearColor Linear(Packed);
				Mean += FVector(Linear.R, Linear.G, Linear.B);
				Colours.Add(Packed);
			}
			Mean /= double(Leaves.Num());
			UE_LOG(LogEnvGen, Display, TEXT("Lawn %d texture-pixel green fractions by spatial quartile: %.4f %.4f %.4f %.4f"), Surface,
				double(SpatialGreen[0]) / FMath::Max<int64>(SpatialTotals[0], 1), double(SpatialGreen[1]) / FMath::Max<int64>(SpatialTotals[1], 1),
				double(SpatialGreen[2]) / FMath::Max<int64>(SpatialTotals[2], 1), double(SpatialGreen[3]) / FMath::Max<int64>(SpatialTotals[3], 1));
			Result.Means.Add(FLinearColor(float(Mean.X), float(Mean.Y), float(Mean.Z)));
			Result.Surfaces.Add(MakeTexture(FString::Printf(TEXT("T_Lawn_%d"), Surface), Pixels, Pixels, TSF_BGRA8,
				reinterpret_cast<const uint8*>(Colours.GetData()), true, Packages));
		}
		TArray<FColor> DeadMasks;
		DeadMasks.Reserve(PaletteRank.Num());
		for (float Rank : PaletteRank)
		{
			DeadMasks.Add(FColor(Rank >= Turf.FieldMix[0].X ? 255 : 0, Rank >= Turf.FieldMix[1].X ? 255 : 0, Rank >= Turf.FieldMix[2].X ? 255 : 0, 255));
		}
		Result.DeadMasks = MakeTexture(TEXT("T_LawnDeadMasks"), Pixels, Pixels, TSF_BGRA8, reinterpret_cast<const uint8*>(DeadMasks.GetData()), false, Packages, TC_VectorDisplacementmap);
		Result.DeadMasks->NeverStream = true;
		Result.DeadMasks->MipGenSettings = TMGS_NoMipmaps;
		Result.DeadMasks->PostEditChange();
		Result.Normal = MakeTexture(TEXT("T_LawnNormal"), Pixels, Pixels, TSF_BGRA8, reinterpret_cast<const uint8*>(Normals.GetData()), false, Packages, TC_Normalmap);
		return Result;
	}

	UMaterialExpression* LawnFarBlend(UMaterial* Material, UMaterialExpression* Here, UMaterialExpression* Eye, UMaterialExpression* SurfaceUp, const FTurf& Turf)
	{
		UMaterialExpressionCustom* Blend = Node<UMaterialExpressionCustom>(Material, -1000, -900);
		Blend->OutputType = CMOT_Float1;
		Blend->Inputs.Empty();
		for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Here"), Here), TPair<const TCHAR*, UMaterialExpression*>(TEXT("Eye"), Eye)})
		{
			FCustomInput& Input = Blend->Inputs.AddDefaulted_GetRef();
			Input.InputName = Pair.Key;
			Input.Input.Connect(0, Pair.Value);
		}
		if (Turf.CalibrationFadeEndCm <= Turf.CalibrationFadeStartCm)
		{
			Blend->Code = TEXT("return 1;");
			return Blend;
		}
		const FString Original = FString::Printf(TEXT("smoothstep(%.3f,%.3f,d)"), Turf.CalibrationFadeStartCm, Turf.CalibrationFadeEndCm);
		float HoldEndCm = 0;
		for (const FTuftVariety& Variety : Turf.Varieties)
		{
			if (Variety.Name == FName(TEXT("clump"))) HoldEndCm = float(Variety.EndCullCm);
		}
		Blend->Code = TEXT("float d=distance(Here,Eye); return ") + Original + TEXT(";");
		if (SurfaceUp && HoldEndCm > Turf.CalibrationFadeEndCm && Turf.GrazingViewSineEnd > Turf.GrazingViewSineStart)
		{
			FCustomInput& Up = Blend->Inputs.AddDefaulted_GetRef();
			Up.InputName = TEXT("Up");
			Up.Input.Connect(0, SurfaceUp);
			Blend->Code = TEXT("float d=distance(Here,Eye); ") + FString::Printf(TEXT("float grazing=1-smoothstep(%.6f,%.6f,saturate(dot(normalize(Up),(Eye-Here)/max(d,1)))); return lerp("), Turf.GrazingViewSineStart, Turf.GrazingViewSineEnd)
				+ Original + FString::Printf(TEXT(",smoothstep(%.3f,%.3f,d),grazing);"), Turf.CalibrationFadeEndCm, HoldEndCm);
		}
		return Blend;
	}

	UMaterialExpression* LawnSurface(UMaterial* Material, UMaterialExpression* FarAlbedo, UMaterialExpression* SiteAlbedo,
		const FLawnTextures& Lawn, UMaterialExpression* Coords, UMaterialExpression* FarBlend, const FManifest& Manifest, bool bVegetation = false, bool bBladeRoot = false)
	{
		if (!Lawn.ColourControls || Manifest.Turf.FieldGreen.IsEmpty()) return FarAlbedo;
		UMaterialExpressionTextureSample* Controls = Node<UMaterialExpressionTextureSample>(Material, -600, -650);
		Controls->Texture = Lawn.ColourControls;
		Controls->SamplerType = SAMPLERTYPE_LinearColor;
		Controls->SamplerSource = SSM_Wrap_WorldGroupSettings;
		Controls->Coordinates.Connect(0, Coords);
		UMaterialExpressionMultiply* LawnUv = Node<UMaterialExpressionMultiply>(Material, -600, -550);
		LawnUv->A.Connect(0, Coords);
		LawnUv->ConstB = float(Manifest.TileSizeCm / Lawn.RepeatCm);
		UMaterialExpressionCustom* Surface = Node<UMaterialExpressionCustom>(Material, -100, -600);
		Surface->OutputType = CMOT_Float3;
		Surface->Inputs.Empty();
		for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Far"), FarAlbedo),
			TPair<const TCHAR*, UMaterialExpression*>(TEXT("Site"), SiteAlbedo),
			TPair<const TCHAR*, UMaterialExpression*>(TEXT("Condition"), Controls),
			TPair<const TCHAR*, UMaterialExpression*>(TEXT("FarBlend"), FarBlend)})
		{
			FCustomInput& Input = Surface->Inputs.AddDefaulted_GetRef();
			Input.InputName = Pair.Key;
			Input.Input.Connect(0, Pair.Value);
		}
		FString Code;
		for (int32 Index = 0; Index < Lawn.Surfaces.Num(); ++Index)
		{
			UMaterialExpressionTextureSample* Leaves = Node<UMaterialExpressionTextureSample>(Material, -400, -550 + Index * 100);
			Leaves->Texture = Lawn.Surfaces[Index];
			Leaves->SamplerType = SAMPLERTYPE_Color;
			Leaves->SamplerSource = SSM_Wrap_WorldGroupSettings;
			Leaves->Coordinates.Connect(0, LawnUv);
			if (bBladeRoot)
			{
				// A blade keeps the colour of its root, at the same mip as its living/dead height mask.
				Leaves->MipValueMode = TMVM_MipLevel;
				Leaves->ConstMipValue = 0;
			}
			FCustomInput& Input = Surface->Inputs.AddDefaulted_GetRef();
			Input.InputName = FName(*FString::Printf(TEXT("Lawn%d"), Index));
			Input.Input.Connect(0, Leaves);
			if (bVegetation)
			{
				FCustomInput& Alpha = Surface->Inputs.AddDefaulted_GetRef();
				Alpha.InputName = FName(*FString::Printf(TEXT("Soil%d"), Index));
				Alpha.Input.Connect(4, Leaves);
				const FLinearColor Delta = (Manifest.Turf.FieldDry[Index] - Lawn.BaseColours[Index]) * 1.2f;
				Code += FString::Printf(TEXT("Lawn%d += Soil%d*float3(%.9f,%.9f,%.9f);"), Index, Index, Delta.R, Delta.G, Delta.B);
			}
		}
		const FTurf& Turf = Manifest.Turf;
		// One maintained reference preserves condition colour differences; site luminance supplies local variation.
		const FLinearColor Reference = Lawn.Means[0];
		const float ReferenceY = Reference.R * 0.2126f + Reference.G * 0.7152f + Reference.B * 0.0722f;
		const float CanopyShade = bVegetation ? 1.f : Turf.RootShade;
		if (!bBladeRoot && Reference.G > 0.f)
		{
			// Retain some maintained-turf chroma in distant grass without changing its aerial luminance or blue channel.
			Code += FString::Printf(TEXT(R"(
float gTarget=dot(Far.rg,float2(0.2126,0.7152))/(0.7152+0.2126*%.9f);
float d=0.60*(1-smoothstep(0.55,0.85,Condition.r))*(1-saturate(Condition.g))*max(0,gTarget-Far.g);
Far+=d*float3(-0.7152/0.2126,1,0);
)"), Reference.R / Reference.G);
		}
		Surface->Code = Code + FString::Printf(TEXT("float3 lawn=lerp(lerp(Lawn0,Lawn1,Condition.r),Lawn2,Condition.g); float brightness=dot(Site,float3(0.2126,0.7152,0.0722))/max(%.9f,0.0001); return lerp(lawn*brightness*%.6f,Far,FarBlend);"), ReferenceY, CanopyShade);
		return Surface;
	}

	UMaterialExpression* NearSurfaceWeights(UMaterial* Material, UMaterialExpression* Coords, UTexture2D* RootBoundary,
		UTexture2D* FallbackWeights, const FManifest& Manifest)
	{
		UMaterialExpressionTextureSample* FallbackAt = Node<UMaterialExpressionTextureSample>(Material, -900, 1700);
		FallbackAt->Texture = FallbackWeights;
		FallbackAt->SamplerType = SAMPLERTYPE_LinearColor;
		FallbackAt->Coordinates.Connect(0, Coords);
		FallbackAt->MipValueMode = TMVM_MipLevel;
		FallbackAt->ConstMipValue = 0;
		UMaterialExpression* RootWeight = FallbackAt;
		if (RootBoundary)
		{
			UMaterialExpressionCustom* NativeUv = Node<UMaterialExpressionCustom>(Material, -900, 1600);
			NativeUv->OutputType = CMOT_Float2;
			NativeUv->Inputs.Empty();
			FCustomInput& In = NativeUv->Inputs.AddDefaulted_GetRef();
			In.InputName = TEXT("UV");
			In.Input.Connect(0, Coords);
			NativeUv->Code = FString::Printf(TEXT("return (UV*%.6f-float2(%.6f,%.6f))/float2(%.6f,%.6f);"), Manifest.TileSizeCm / 100, Manifest.OrthoSouthM, Manifest.OrthoWestM, Manifest.OrthoNorthM, Manifest.OrthoEastM);
			UMaterialExpressionTextureSample* NativeAt = Node<UMaterialExpressionTextureSample>(Material, -700, 1600);
			NativeAt->Texture = RootBoundary;
			NativeAt->SamplerType = SAMPLERTYPE_LinearColor;
			NativeAt->Coordinates.Connect(0, NativeUv);
			NativeAt->MipValueMode = TMVM_MipLevel;
			NativeAt->ConstMipValue = 0;
			UMaterialExpressionCustom* Combined = Node<UMaterialExpressionCustom>(Material, -500, 1600);
			Combined->OutputType = CMOT_Float3;
			Combined->Inputs.Empty();
			for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Fallback"), FallbackAt), TPair<const TCHAR*, UMaterialExpression*>(TEXT("Native"), NativeAt), TPair<const TCHAR*, UMaterialExpression*>(TEXT("UV"), NativeUv)})
			{
				FCustomInput& Input = Combined->Inputs.AddDefaulted_GetRef();
				Input.InputName = Pair.Key;
				Input.Input.Connect(0, Pair.Value);
			}
			FCustomInput& Alpha = Combined->Inputs.AddDefaulted_GetRef();
			Alpha.InputName = TEXT("NativeAlpha");
			Alpha.Input.Connect(4, NativeAt);
			Combined->Code = TEXT("float3 weights=all(UV>=0)&&all(UV<1) ? Native.rgb+Fallback.rgb*NativeAlpha : Fallback.rgb; return weights/max(dot(weights,float3(1,1,1)),0.0001);");
			RootWeight = Combined;
		}
		return RootWeight;
	}

	float BladeArchPeak(float Arch)
	{
		const float T = Arch > 1.f / PI ? FMath::Acos(-1.f / (PI * Arch)) / PI : 1.f;
		return T + Arch * FMath::Sin(PI * T);
	}

	// The strip is a sequence of planar trapezoids. Area is linear in its root half-width.
	double BladeUnitArea(float Height, float Span, float Arch, int32 Segments)
	{
		const float Peak = BladeArchPeak(Arch);
		float PreviousX = 0, PreviousZ = -2, PreviousWidth = 0.2f;
		double Area = 0;
		for (int32 Level = 1; Level <= Segments; ++Level)
		{
			const float T = float(Level) / Segments;
			const float X = Span * T * T, Z = Height * (T + Arch * FMath::Sin(PI * T)) / Peak - 2 * (1 - T);
			const float Width = (1 - T) * FMath::Lerp(0.2f, 1.f, FMath::Min(T * 4.f, 1.f));
			Area += (PreviousWidth + Width) * FMath::Sqrt(FMath::Square(double(X) - PreviousX) + FMath::Square(double(Z) - PreviousZ));
			PreviousX = X;
			PreviousZ = Z;
			PreviousWidth = Width;
		}
		return Area;
	}

	struct FGrassBlade
	{
		FVector2f Root, Along, Across;
		float Height, Width, Lean, Arch, Seed;
		FLinearColor Colour;
		float TipTwistRad = 0, CupDepthHalfWidth = 0;
	};

	struct FNearGeometryMetrics
	{
		double RawAreaCm2 = 0, FinalAreaCm2 = 0;
		float AreaScale = 1, MaxVertexDistance = 0, MaxBladeDistance = 0;
		float MaxPeakCm = 0, MaxRootPlanarCm = 0, MaxWidthCm = 0, MinZCm = 0;
		float MinNormalWindingDot = 1;
	};

	TOptional<FNearGeometryMetrics> AppendCuppedNearTuft(FMeshDescription& Mesh, FPolygonGroupID Group,
		TConstArrayView<FGrassBlade> Blades, double ReferenceAreaCm2)
	{
		constexpr int32 Segments = 5, Columns = 3, Tip = Segments * Columns, VertexCount = Tip + 1;
		struct FLeafGeometry { FVector3f Points[VertexCount]; };
		TArray<FLeafGeometry> Leaves;
		Leaves.SetNum(Blades.Num());
		TArray<FIntVector> Triangles;
		for (int32 Row = 0; Row < Segments - 1; ++Row)
		{
			for (int32 Column = 0; Column < Columns - 1; ++Column)
			{
				const int32 A = Row * Columns + Column, B = A + 1, C = B + Columns, D = A + Columns;
				Triangles.Add(FIntVector(A, B, C));
				Triangles.Add(FIntVector(A, C, D));
			}
		}
		for (int32 Column = 0; Column < Columns - 1; ++Column)
		{
			Triangles.Add(FIntVector((Segments - 1) * Columns + Column, (Segments - 1) * Columns + Column + 1, Tip));
		}
		const auto Cross = [](const FLeafGeometry& Leaf, const FIntVector& Triangle)
		{
			const FVector3d A(Leaf.Points[Triangle.X]);
			return FVector3d::CrossProduct(FVector3d(Leaf.Points[Triangle.Z]) - A, FVector3d(Leaf.Points[Triangle.Y]) - A);
		};
		FNearGeometryMetrics Metrics;
		for (int32 I = 0; I < Blades.Num(); ++I)
		{
			const FGrassBlade& Blade = Blades[I];
			FLeafGeometry& Leaf = Leaves[I];
			const FVector3f Root(Blade.Root.X, Blade.Root.Y, 0), Along(Blade.Along.X, Blade.Along.Y, 0), Across(Blade.Across.X, Blade.Across.Y, 0);
			const float Peak = BladeArchPeak(Blade.Arch);
			for (int32 Row = 0; Row <= Segments; ++Row)
			{
				const float T = float(Row) / Segments;
				const FVector3f Centre = Along * (Blade.Lean * T * T)
					+ FVector3f(0, 0, Blade.Height * (T + Blade.Arch * FMath::Sin(PI * T)) / Peak - 2 * (1 - T));
				if (Row == Segments)
				{
					Leaf.Points[Tip] = Root + Centre;
					break;
				}
				const FVector3f Tangent = (Along * (2 * Blade.Lean * T)
					+ FVector3f(0, 0, Blade.Height * (1 + Blade.Arch * PI * FMath::Cos(PI * T)) / Peak + 2)).GetSafeNormal();
				const FVector3f Normal = FVector3f::CrossProduct(Tangent, Across);
				const float Angle = Blade.TipTwistRad * (3 * T * T - 2 * T * T * T);
				const FVector3f TwistedAcross = Across * FMath::Cos(Angle) + Normal * FMath::Sin(Angle);
				const FVector3f TwistedNormal = -Across * FMath::Sin(Angle) + Normal * FMath::Cos(Angle);
				const float Width = Blade.Width * (1 - T) * FMath::Lerp(0.2f, 1.f, FMath::Min(4 * T, 1.f));
				const float Cup = Blade.CupDepthHalfWidth * FMath::Sin(PI * T);
				for (int32 Column = 0; Column < Columns; ++Column)
				{
					const float U = 2.f * Column / (Columns - 1) - 1;
					Leaf.Points[Row * Columns + Column] = Root + Centre + Width * (U * TwistedAcross + Cup * U * U * TwistedNormal);
				}
			}
			for (const FIntVector& Triangle : Triangles)
			{
				const double Area = Cross(Leaf, Triangle).Size() * 0.5;
				if (!FMath::IsFinite(Area) || Area <= 0) return {};
				Metrics.RawAreaCm2 += Area;
			}
		}
		// Scaling about each unchanged root holds total triangle area without flattening individual leaf variation.
		Metrics.AreaScale = float(FMath::Sqrt(ReferenceAreaCm2 / Metrics.RawAreaCm2));
		if (!FMath::IsFinite(Metrics.AreaScale) || Metrics.AreaScale <= 0) return {};
		FStaticMeshAttributes Attributes(Mesh);
		auto Positions = Attributes.GetVertexPositions();
		auto Normals = Attributes.GetVertexInstanceNormals();
		auto Uvs = Attributes.GetVertexInstanceUVs();
		auto Colours = Attributes.GetVertexInstanceColors();
		for (int32 I = 0; I < Blades.Num(); ++I)
		{
			const FGrassBlade& Blade = Blades[I];
			FLeafGeometry& Leaf = Leaves[I];
			const FVector3f Root(Blade.Root.X, Blade.Root.Y, 0);
			FVector3f VertexNormals[VertexCount] = {};
			FVertexInstanceID Instances[VertexCount];
			for (FVector3f& Point : Leaf.Points)
			{
				Point = Root + Metrics.AreaScale * (Point - Root);
				if (Point.ContainsNaN()) return {};
				Metrics.MaxVertexDistance = FMath::Max(Metrics.MaxVertexDistance, Point.Size());
				Metrics.MaxBladeDistance = FMath::Max(Metrics.MaxBladeDistance, (Point - Root).Size());
				Metrics.MaxRootPlanarCm = FMath::Max(Metrics.MaxRootPlanarCm, FVector2f(Point.X - Root.X, Point.Y - Root.Y).Size());
				Metrics.MaxPeakCm = FMath::Max(Metrics.MaxPeakCm, Point.Z);
				Metrics.MinZCm = FMath::Min(Metrics.MinZCm, Point.Z);
			}
			for (int32 Row = 0; Row < Segments; ++Row)
			{
				Metrics.MaxWidthCm = FMath::Max(Metrics.MaxWidthCm, (Leaf.Points[Row * Columns + Columns - 1] - Leaf.Points[Row * Columns]).Size());
			}
			for (const FIntVector& Triangle : Triangles)
			{
				const FVector3d FaceNormal = Cross(Leaf, Triangle);
				const double Area = FaceNormal.Size() * 0.5;
				if (!FMath::IsFinite(Area) || Area <= 0) return {};
				Metrics.FinalAreaCm2 += Area;
				VertexNormals[Triangle.X] += FVector3f(FaceNormal);
				VertexNormals[Triangle.Y] += FVector3f(FaceNormal);
				VertexNormals[Triangle.Z] += FVector3f(FaceNormal);
			}
			for (int32 V = 0; V < VertexCount; ++V)
			{
				const FVertexID Vertex = Mesh.CreateVertex();
				Positions[Vertex] = Leaf.Points[V];
				const FVertexInstanceID Instance = Mesh.CreateVertexInstance(Vertex);
				Instances[V] = Instance;
				Normals[Instance] = VertexNormals[V].GetSafeNormal();
				if (Normals[Instance].IsNearlyZero()) return {};
				Uvs.Set(Instance, 0, Blade.Root);
				Uvs.Set(Instance, 1, FVector2f(0, 0));
				Uvs.Set(Instance, 2, FVector2f(Blade.Colour.R, Blade.Colour.G));
				Uvs.Set(Instance, 3, FVector2f(Blade.Colour.B, Blade.Seed));
				const float T = V == Tip ? 1.f : float(V / Columns) / Segments;
				Colours[Instance] = FVector4f(T, T, T, 1);
			}
			for (const FIntVector& Triangle : Triangles)
			{
				const FVector3f FaceNormal(Cross(Leaf, Triangle).GetSafeNormal());
				for (const int32 V : {Triangle.X, Triangle.Y, Triangle.Z})
				{
					Metrics.MinNormalWindingDot = FMath::Min(Metrics.MinNormalWindingDot, FVector3f::DotProduct(Normals[Instances[V]], FaceNormal));
				}
				Mesh.CreatePolygon(Group, {Instances[Triangle.X], Instances[Triangle.Y], Instances[Triangle.Z]});
			}
		}
		return Metrics;
	}

	/** A tuft of tapered, leaning blades, base at the origin, as geometry so it casts and takes light like turf. */
	UStaticMesh* MakeGrassTuft(UMaterial* Material, const FTuftVariety& Variety, const TArray<FLinearColor>& BladeColours, int32 Index, TArray<UPackage*>& Packages)
	{
		UStaticMesh* Mesh = NewAsset<UStaticMesh>(TEXT("SM_GrassTuft_") + Variety.Name.ToString(), Packages);
		FMeshDescription Description;
		FStaticMeshAttributes Attributes(Description);
		Attributes.Register();
		TVertexAttributesRef<FVector3f> Positions = Attributes.GetVertexPositions();
		TVertexInstanceAttributesRef<FVector3f> Normals = Attributes.GetVertexInstanceNormals();
		TVertexInstanceAttributesRef<FVector2f> Uvs = Attributes.GetVertexInstanceUVs();
		TVertexInstanceAttributesRef<FVector4f> Colours = Attributes.GetVertexInstanceColors();
		TPolygonGroupAttributesRef<FName> Slots = Attributes.GetPolygonGroupMaterialSlotNames();
		const FPolygonGroupID Group = Description.CreatePolygonGroup();
		Slots[Group] = FName(TEXT("Blade"));
		// The blade's own colour rides in the third and fourth UV channels (red and green, then blue): vertex colour is
		// 8 bits and holds how far up the blade a point is, and the mesh build writes its own unwrap into the second.
		const bool bNear = Variety.Name == FName(TEXT("near"));
		const bool bCuppedNear = bNear && Variety.BentShape.IsSet() && Variety.BentShape->Section.IsSet();
		Uvs.SetNumChannels(bNear || Variety.Name == FName(TEXT("broadleaf")) ? 4 : 5);
		FRandomStream Random(7 + Index);
		FRandomStream ShapeRandom(7919 + Index);
		float MaxVertexDistance = 0, MaxBladeDistance = 0, MaxSpan = 0;
		double ReferenceAreaSum = 0, RawAreaSum = 0, ActualAreaSum = 0;
		constexpr int32 Segments = 3;
		if (Variety.Name == FName(TEXT("broadleaf")))
		{
			for (int32 Leaf = 0; Leaf < 3; ++Leaf)
			{
				const float Angle = Leaf * 2 * PI / 3;
				const FVector2f Direction(FMath::Cos(Angle), FMath::Sin(Angle));
				const FVector2f Across(-Direction.Y, Direction.X);
				const float Length = Variety.WidthMaxCm;
				const FVector2f Centre = Direction * Length;
				const auto Vertex = [&](const FVector2f& Point, float Height, float Shade)
				{
					const FVertexID Id = Description.CreateVertex();
					Positions[Id] = FVector3f(Point.X, Point.Y, Height);
					const FVertexInstanceID Instance = Description.CreateVertexInstance(Id);
					Normals[Instance] = FVector3f(0, 0, 1);
					Uvs.Set(Instance, 0, Point / (Length * 4) + FVector2f(0.5f));
					Uvs.Set(Instance, 1, FVector2f(0, 0));
					Uvs.Set(Instance, 2, FVector2f(0.85f, 1.05f));
					Uvs.Set(Instance, 3, FVector2f(0.8f, 0));
					Colours[Instance] = FVector4f(Shade, Shade, Shade, 1);
					return Instance;
				};
				const FVertexInstanceID Middle = Vertex(Centre, Variety.HeightMaxCm, 1);
				Description.CreatePolygon(Group, {Middle, Vertex(FVector2f(0, 0), 0, 0), Vertex(Centre + Across * 0.1f, Variety.HeightMaxCm, 0.8f)});
				for (int32 Edge = 0; Edge < 8; ++Edge)
				{
					const auto Rim = [&](int32 Step)
					{
						const float Around = Step * 2 * PI / 8;
						return Vertex(Centre + Direction * (Length * FMath::Cos(Around)) + Across * (Length * 0.65f * FMath::Sin(Around)), Variety.HeightMinCm, 0.5f);
					};
					Description.CreatePolygon(Group, {Middle, Rim(Edge), Rim(Edge + 1)});
				}
			}
		}
		TArray<FGrassBlade> Blades;
		for (int32 Blade = 0; Blade < Variety.Blades; ++Blade)
		{
			if (Variety.Name == FName(TEXT("broadleaf")))
			{
				break;
			}
			const float Around = Random.FRand() * 2 * PI;
			const FVector2f Root = FVector2f(FMath::Cos(Around), FMath::Sin(Around)) * FMath::Sqrt(Random.FRand()) * Variety.RadiusCm;
			const float Facing = Random.FRand() * 2 * PI;
			const FVector2f Along(FMath::Cos(Facing), FMath::Sin(Facing)), Across(-Along.Y, Along.X);
			float Height = Random.FRandRange(Variety.HeightMinCm, Variety.HeightMaxCm);
			const float Width = Random.FRandRange(Variety.WidthMinCm, Variety.WidthMaxCm) / 2;
			// Dealt in turn, so a tuft holds the colours in the equal shares they were measured in.
			FLinearColor Own = BladeColours.IsEmpty() ? FLinearColor::White : BladeColours[Blade % BladeColours.Num()];
			if (Blade % 13 == 0)
			{
				Own *= FLinearColor(1.10f, 0.94f, 0.72f);
			}
			float Lean = Random.FRandRange(0.15f, 1.35f) * Height;
			float Arch = Random.FRandRange(0.f, 0.55f);
			const float BladeSeed = Random.FRand();
			const double ReferenceUnitArea = BladeUnitArea(Height, Lean, Arch, Segments);
			const double ReferenceArea = Width * ReferenceUnitArea;
			if (bNear && Variety.BentShape.IsSet())
			{
				const FBentBladeShape& Shape = Variety.BentShape.GetValue();
				const float NominalHeight = Height;
				Height *= ShapeRandom.FRandRange(Shape.PeakHeightFactor.X, Shape.PeakHeightFactor.Y);
				Lean = NominalHeight * ShapeRandom.FRandRange(Shape.SpanHeightRatio.X, Shape.SpanHeightRatio.Y);
				Arch = ShapeRandom.FRandRange(Shape.Arch.X, Shape.Arch.Y);
			}
			ReferenceAreaSum += ReferenceArea;
			RawAreaSum += Width * BladeUnitArea(Height, Lean, Arch, Segments);
			Blades.Add(FGrassBlade{Root, Along, Across, Height, Width, Lean, Arch, BladeSeed, Own});
		}
		if (bCuppedNear)
		{
			const FNearSectionPrior& Section = Variety.BentShape->Section.GetValue();
			// New section draws follow the complete legacy shape pass, so existing leaf dimensions and seeds stay fixed.
			for (FGrassBlade& Blade : Blades)
			{
				const float Draw = ShapeRandom.FRand();
				const float Magnitude = FMath::Lerp(Section.TipTwistMagnitudeRad.X, Section.TipTwistMagnitudeRad.Y, Draw < 0.5f ? Draw * 2 : (Draw - 0.5f) * 2);
				Blade.TipTwistRad = Draw < 0.5f ? -Magnitude : Magnitude;
				Blade.CupDepthHalfWidth = ShapeRandom.FRandRange(Section.CupDepthHalfWidth.X, Section.CupDepthHalfWidth.Y);
			}
			const TOptional<FNearGeometryMetrics> Geometry = AppendCuppedNearTuft(Description, Group, Blades, ReferenceAreaSum);
			if (!Geometry.IsSet())
			{
				UE_LOG(LogEnvGen, Error, TEXT("near cup dimensions cannot produce finite positive-area float geometry with valid normals"));
				return nullptr;
			}
			const FNearGeometryMetrics& Metrics = Geometry.GetValue();
			ActualAreaSum = Metrics.FinalAreaCm2;
			MaxVertexDistance = Metrics.MaxVertexDistance;
			MaxBladeDistance = Metrics.MaxBladeDistance;
			MaxSpan = Metrics.MaxRootPlanarCm;
			UE_LOG(LogEnvGen, Display, TEXT("Near cup section: raw area %.6f cm2, scale %.6f, final peak %.4f cm, root reach %.4f cm, width %.4f cm, foot %.4f cm, minimum normal-winding dot %.6f"),
				Metrics.RawAreaCm2, Metrics.AreaScale, Metrics.MaxPeakCm, Metrics.MaxRootPlanarCm, Metrics.MaxWidthCm, Metrics.MinZCm, Metrics.MinNormalWindingDot);
		}
		else
		{
			const float TuftWidthScale = bNear && Variety.BentShape.IsSet() ? float(ReferenceAreaSum / RawAreaSum) : 1.f;
			for (const FGrassBlade& Blade : Blades)
			{
				const FVector2f& Root = Blade.Root;
				const FVector2f& Along = Blade.Along;
				const FVector2f& Across = Blade.Across;
				const float Height = Blade.Height, Lean = Blade.Lean, Arch = Blade.Arch, BladeSeed = Blade.Seed;
				const float Width = Blade.Width * TuftWidthScale;
				const FLinearColor& Own = Blade.Colour;
				const float Peak = BladeArchPeak(Arch);
				double ActualArea = 0;
				// Left and right edge vertices per level, and one at the tip.
				TArray<FVertexInstanceID> Left, Right;
				FVertexInstanceID Tip;
				const auto Add = [&](float T, float Side)
				{
					const float RootWidth = FMath::Lerp(0.2f, 1.f, FMath::Min(T * 4.f, 1.f));
					const FVector2f Plan = Root + Along * (Lean * T * T) + Across * (Side * Width * (1.f - T) * RootWidth);
					const FVertexID Vertex = Description.CreateVertex();
					// Keep the flat foot below the surface, including the blade material's small relief offset.
					Positions[Vertex] = FVector3f(Plan.X, Plan.Y, Height * (T + Arch * FMath::Sin(PI * T)) / Peak - 2.f * (1.f - T));
					const FVertexInstanceID Instance = Description.CreateVertexInstance(Vertex);
					Normals[Instance] = bNear ? FVector3f::ZeroVector : FVector3f(Along.X * 0.6f + Across.X * Side * 0.4f,
						Along.Y * 0.6f + Across.Y * Side * 0.4f, 1.f).GetSafeNormal();
					if (bNear)
					{
						MaxVertexDistance = FMath::Max(MaxVertexDistance, Positions[Vertex].Size());
						MaxBladeDistance = FMath::Max(MaxBladeDistance, (Positions[Vertex] - FVector3f(Root.X, Root.Y, 0)).Size());
					}
					Uvs.Set(Instance, 0, bNear ? Root : FVector2f(Side * 0.5f + 0.5f, T));
					Uvs.Set(Instance, 1, FVector2f(0.f, 0.f));
					Uvs.Set(Instance, 2, FVector2f(Own.R, Own.G));
					Uvs.Set(Instance, 3, FVector2f(Own.B, BladeSeed));
					if (!bNear) Uvs.Set(Instance, 4, Root);
					Colours[Instance] = FVector4f(T, T, T, 1.f);
					return Instance;
				};
				for (int32 Level = 0; Level < Segments; ++Level)
				{
					Left.Add(Add(float(Level) / Segments, -1.f));
					Right.Add(Add(float(Level) / Segments, 1.f));
				}
				Tip = Add(1.f, 0.f);
				const auto Triangle = [&](FVertexInstanceID A, FVertexInstanceID B, FVertexInstanceID C)
				{
					Description.CreatePolygon(Group, {A, B, C});
					if (bNear)
					{
						const FVector3f P = Positions[Description.GetVertexInstanceVertex(A)];
						const FVector3f Cross = FVector3f::CrossProduct(Positions[Description.GetVertexInstanceVertex(C)] - P, Positions[Description.GetVertexInstanceVertex(B)] - P);
						Normals[A] += Cross;
						Normals[B] += Cross;
						Normals[C] += Cross;
						ActualArea += Cross.Size() * 0.5;
					}
				};
				for (int32 Level = 0; Level < Segments - 1; ++Level)
				{
					Triangle(Left[Level], Right[Level], Right[Level + 1]);
					Triangle(Left[Level], Right[Level + 1], Left[Level + 1]);
				}
				Triangle(Left[Segments - 1], Right[Segments - 1], Tip);
				if (bNear)
				{
					for (int32 Level = 0; Level < Segments; ++Level)
					{
						Normals[Left[Level]] = Normals[Left[Level]].GetSafeNormal();
						Normals[Right[Level]] = Normals[Right[Level]].GetSafeNormal();
					}
					Normals[Tip] = Normals[Tip].GetSafeNormal();
					ActualAreaSum += ActualArea;
					MaxSpan = FMath::Max(MaxSpan, Lean);
				}
			}
		}
		Mesh->GetStaticMaterials().Add(FStaticMaterial(Material, FName(TEXT("Blade"))));
		if (bNear)
		{
			Mesh->SetNumSourceModels(1);
			Mesh->GetSourceModel(0).BuildSettings.bRecomputeNormals = false;
			FMeshNaniteSettings& Nanite = Mesh->GetNaniteSettings();
			Nanite.bEnabled = true;
			Nanite.ShapePreservation = ENaniteShapePreservation::PreserveArea;
			// UV0 stores a blade root, not a surface coordinate that can be interpolated between leaves.
			Nanite.bLerpUVs = false;
		}
		UStaticMesh::FBuildMeshDescriptionsParams Params;
		Params.bBuildSimpleCollision = false;
		// A full build, not a fast one: on 5.8.4 the engine builds a fast-built tuft's instances and draws none of
		// them in a level without Nanite foliage (gates/grass-drawn.ps1). What the fast build leaves out is not known.
		Params.bFastBuild = false;
		if (bNear)
		{
			// Collapse is bounded about the tuft origin; growth is bounded about each blade root.
			Material->MaxWorldPositionOffsetDisplacement = FMath::Max(MaxVertexDistance * Variety.ScaleMax + 5, MaxBladeDistance * Variety.ScaleMax + 6) + 1;
			UMaterialEditingLibrary::RecompileMaterial(Material);
			UE_LOG(LogEnvGen, Display, TEXT("Near canopy shape: reference area %.6f cm2, actual area %.6f cm2, total relative error %.8f, max span %.4f cm, max WPO %.4f cm, source vertices %d, triangle polygons %d"),
				ReferenceAreaSum, ActualAreaSum, FMath::Abs(ActualAreaSum / ReferenceAreaSum - 1), MaxSpan, Material->MaxWorldPositionOffsetDisplacement, Description.Vertices().Num(), Description.Polygons().Num());
		}
		Mesh->BuildFromMeshDescriptions({&Description}, Params);
		return Mesh;
	}

	/**
	 * The blade's material: the grass class's own colour (its mean photo colour times the albedo scale), darker at the
	 * root and lighter at the tip, and a little different from tuft to tuft.
	 */
	UMaterial* MakeBladeMaterial(UTexture2D* Macro, UTexture2D* Growth, UTexture2D* Condition, UTexture2D* NearCondition, UTexture2D* RootBoundary, UTexture2D* FallbackWeights, UTexture2D* StreetscapeMask, const FLawnTextures& Lawn, const FManifest& Manifest, const FTuftVariety& Variety, TArray<UPackage*>& Packages)
	{
		UMaterial* Material = NewAsset<UMaterial>(TEXT("M_GrassBlade_") + Variety.Name.ToString(), Packages);
		Material->TwoSided = true;
		Material->bUsedWithInstancedStaticMeshes = true;
		if (Variety.Name == FName(TEXT("near")))
		{
			Material->SetUsageByFlag(MATUSAGE_Nanite, true);
		}
		// The ground's own colour under the blade: the macro map read at the blade's place, as the ground reads it. Along
		// the landscape's axes (north, east) one tile is one repeat, from its south-west corner.
		UMaterialExpressionWorldPosition* Place = Node<UMaterialExpressionWorldPosition>(Material, -1100, -100);
		Place->WorldPositionShaderOffset = WPT_ExcludeAllShaderOffsets;
		// Masks stay in the input grid even when the flight world's actors face true north.
		const auto TileCoords = [&](UMaterialExpression* Position, double RepeatCm, int32 Y)
		{
			UMaterialExpressionCustom* Coordinates = Node<UMaterialExpressionCustom>(Material, -900, Y);
			Coordinates->OutputType = CMOT_Float2;
			FCustomInput& Input = Coordinates->Inputs.AddDefaulted_GetRef();
			Input.InputName = TEXT("P");
			Input.Input.Connect(0, Position);
			const double Angle = FMath::DegreesToRadians(Manifest.GridToWorldYawDeg);
			Coordinates->Code = FString::Printf(TEXT("return (float2(%0.12f*P.x+(%0.12f)*P.y, %0.12f*P.y-(%0.12f)*P.x)+%.6f)/%.6f;"),
				FMath::Cos(Angle), FMath::Sin(Angle), FMath::Cos(Angle), FMath::Sin(Angle), Manifest.TileSizeCm / 2, RepeatCm);
			return Coordinates;
		};
		UMaterialExpression* Coords = TileCoords(Place, Manifest.TileSizeCm, -100);
		UMaterialExpressionConstant3Vector* Origin = Node<UMaterialExpressionConstant3Vector>(Material, -1100, 1150);
		Origin->Constant = FLinearColor(0, 0, 0);
		UMaterialExpressionTransformPosition* Root = Node<UMaterialExpressionTransformPosition>(Material, -900, 1150);
		Root->Input.Connect(0, Origin);
		Root->TransformSourceType = Variety.Name == FName(TEXT("near")) ? TRANSFORMPOSSOURCE_Instance : TRANSFORMPOSSOURCE_Local;
		Root->TransformType = TRANSFORMPOSSOURCE_World;
		UMaterialExpression* BladeRoot = Root;
		if (Variety.Name != FName(TEXT("broadleaf")))
		{
			UMaterialExpressionTextureCoordinate* BladeRootUv = Node<UMaterialExpressionTextureCoordinate>(Material, -1500, 1600);
			// Nanite supports four UV channels; near roots use the otherwise unread surface UV0.
			BladeRootUv->CoordinateIndex = Variety.Name == FName(TEXT("near")) ? 0 : 4;
			UMaterialExpressionTransformPosition* PerBladeRoot = Node<UMaterialExpressionTransformPosition>(Material, -1300, 1600);
			UMaterialExpressionAppendVector* LocalRoot = Node<UMaterialExpressionAppendVector>(Material, -1400, 1600);
			LocalRoot->A.Connect(0, BladeRootUv);
			LocalRoot->B.Connect(0, Node<UMaterialExpressionConstant>(Material, -1500, 1700));
			PerBladeRoot->Input.Connect(0, LocalRoot);
			PerBladeRoot->TransformSourceType = Variety.Name == FName(TEXT("near")) ? TRANSFORMPOSSOURCE_Instance : TRANSFORMPOSSOURCE_Local;
			PerBladeRoot->TransformType = TRANSFORMPOSSOURCE_World;
			BladeRoot = PerBladeRoot;
		}
		UMaterialExpression* RootCoords = TileCoords(BladeRoot, Manifest.TileSizeCm, 1600);
		UMaterialExpressionVertexInterpolator* ColourCoords = Node<UMaterialExpressionVertexInterpolator>(Material, -650, -300);
		ColourCoords->Input.Connect(0, RootCoords);
		UMaterialExpressionTextureSample* Ground = Node<UMaterialExpressionTextureSample>(Material, -500, -100);
		Ground->Texture = Macro;
		Ground->SamplerType = SAMPLERTYPE_Color;
		Ground->SamplerSource = SSM_Wrap_WorldGroupSettings;
		Ground->Coordinates.Connect(0, Coords);
		UMaterialExpressionMultiply* Albedo = Node<UMaterialExpressionMultiply>(Material, -350, -100);
		Albedo->A.Connect(0, Ground);
		Albedo->ConstB = Manifest.AlbedoScale;
		UMaterialExpressionCameraPositionWS* ColourEye = Node<UMaterialExpressionCameraPositionWS>(Material, -800, -750);
		UMaterialExpression* CanopyUp = nullptr;
		if (Variety.Name == FName(TEXT("clump")) || Variety.Name == FName(TEXT("tall")))
		{
			UMaterialExpressionConstant3Vector* LocalUp = Node<UMaterialExpressionConstant3Vector>(Material, -1200, -850);
			LocalUp->Constant = FLinearColor(0, 0, 1);
			UMaterialExpressionTransform* WorldUp = Node<UMaterialExpressionTransform>(Material, -1000, -850);
			WorldUp->Input.Connect(0, LocalUp);
			WorldUp->TransformSourceType = TRANSFORMSOURCE_Local;
			WorldUp->TransformType = TRANSFORM_World;
			CanopyUp = WorldUp;
		}
		UMaterialExpression* LawnBlend = LawnFarBlend(Material, Place, ColourEye, CanopyUp, Manifest.Turf);
		UMaterialExpression* FieldAlbedo = LawnSurface(Material, Albedo, Albedo, Lawn, ColourCoords, LawnBlend, Manifest, true, true);

		// The mesh's vertex colour is how far up the blade the point is: 0 at the root, 1 at the tip.
		UMaterialExpressionVertexColor* Along = Node<UMaterialExpressionVertexColor>(Material, -800, 400);
		UMaterialExpressionLinearInterpolate* Shade = Node<UMaterialExpressionLinearInterpolate>(Material, -650, 400);
		Shade->ConstA = Manifest.Turf.RootShade;
		Shade->ConstB = Manifest.Turf.TipShade;
		Shade->Alpha.Connect(1, Along);
		UMaterialExpressionPerInstanceRandom* Random = Node<UMaterialExpressionPerInstanceRandom>(Material, -800, 550);
		UMaterialExpressionLinearInterpolate* Tuft = Node<UMaterialExpressionLinearInterpolate>(Material, -650, 550);
		Tuft->ConstA = 0.95f;
		Tuft->ConstB = 1.05f;
		Tuft->Alpha.Connect(0, Random);
		UMaterialExpressionMultiply* Lit = Node<UMaterialExpressionMultiply>(Material, -350, 100);
		Lit->A.Connect(0, FieldAlbedo);
		Lit->B.Connect(0, Shade);
		UMaterialExpressionMultiply* OfTuft = Node<UMaterialExpressionMultiply>(Material, -200, 100);
		OfTuft->A.Connect(0, Lit);
		OfTuft->B.Connect(0, Tuft);
		// The blade's own colour, from the mesh: red and green in the third UV channel, blue and a stable blade seed in the fourth.
		UMaterialExpressionTextureCoordinate* RedGreen = Node<UMaterialExpressionTextureCoordinate>(Material, -500, 650);
		RedGreen->CoordinateIndex = 2;
		UMaterialExpressionTextureCoordinate* BlueUv = Node<UMaterialExpressionTextureCoordinate>(Material, -500, 750);
		BlueUv->CoordinateIndex = 3;
		UMaterialExpressionComponentMask* Blue = Node<UMaterialExpressionComponentMask>(Material, -350, 750);
		Blue->Input.Connect(0, BlueUv);
		Blue->R = true;
		Blue->G = false;
		Blue->B = false;
		Blue->A = false;
		UMaterialExpressionAppendVector* Own = Node<UMaterialExpressionAppendVector>(Material, -200, 700);
		Own->A.Connect(0, RedGreen);
		Own->B.Connect(0, Blue);
		UMaterialExpressionMultiply* Colour = Node<UMaterialExpressionMultiply>(Material, -50, 100);
		Colour->A.Connect(0, OfTuft);
		Colour->B.Connect(0, Own);
		// Thin blades pass light: lit from behind they glow with their own colour rather than going black.
		Material->SetShadingModel(MSM_TwoSidedFoliage);
		UMaterialExpression* Substrate = LawnSurface(Material, Albedo, Albedo, Lawn, ColourCoords, LawnBlend, Manifest, false, true);
		UMaterialExpressionCustom* RootColour = Node<UMaterialExpressionCustom>(Material, 50, 50);
		RootColour->OutputType = CMOT_Float3;
		RootColour->Inputs.Empty();
		for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Blade"), Colour),
			TPair<const TCHAR*, UMaterialExpression*>(TEXT("Ground"), Substrate),
			TPair<const TCHAR*, UMaterialExpression*>(TEXT("Along"), Along)})
		{
			FCustomInput& Input = RootColour->Inputs.AddDefaulted_GetRef();
			Input.InputName = Pair.Key;
			Input.Input.Connect(0, Pair.Value);
		}
		RootColour->Code = TEXT("return lerp(Ground,Blade,smoothstep(0,0.25,Along.r));");
		UMaterialEditingLibrary::ConnectMaterialProperty(RootColour, TEXT(""), MP_BaseColor);
		UMaterialExpressionMultiply* Transmitted = Node<UMaterialExpressionMultiply>(Material, 100, 150);
		Transmitted->A.Connect(0, RootColour);
		Transmitted->ConstB = 0.45f;
		UMaterialEditingLibrary::ConnectMaterialProperty(Transmitted, TEXT(""), MP_SubsurfaceColor);
		UMaterialExpressionLinearInterpolate* Occlusion = Node<UMaterialExpressionLinearInterpolate>(Material, 100, 250);
		Occlusion->ConstA = 0.4f;
		Occlusion->ConstB = 1.f;
		Occlusion->Alpha.Connect(1, Along);
		UMaterialEditingLibrary::ConnectMaterialProperty(Occlusion, TEXT(""), MP_AmbientOcclusion);
		UMaterialExpressionConstant* Specular = Node<UMaterialExpressionConstant>(Material, 100, 350);
		Specular->R = 0.25f;
		UMaterialEditingLibrary::ConnectMaterialProperty(Specular, TEXT(""), MP_Specular);
		Material->bTangentSpaceNormal = false;
		UMaterialExpressionVertexNormalWS* BladeNormal = Node<UMaterialExpressionVertexNormalWS>(Material, -500, 200);
		UMaterialExpressionCustom* RoundedNormal = Node<UMaterialExpressionCustom>(Material, -200, 200);
		RoundedNormal->OutputType = CMOT_Float3;
		RoundedNormal->Inputs.Empty();
		FCustomInput& VertexNormal = RoundedNormal->Inputs.AddDefaulted_GetRef();
		VertexNormal.InputName = TEXT("N");
		VertexNormal.Input.Connect(0, BladeNormal);
		// Keep the near leaves' authored light response; retain the distant canopy's existing lighting.
		RoundedNormal->Code = Variety.Name == FName(TEXT("near"))
			? TEXT("return normalize(N);")
			: TEXT("float3 n=normalize(N); n.z=abs(n.z); return normalize(lerp(float3(0,0,1),n,0.45));");
		UMaterialEditingLibrary::ConnectMaterialProperty(RoundedNormal, TEXT(""), MP_Normal);
		UMaterialExpressionConstant* Roughness = Node<UMaterialExpressionConstant>(Material, -200, 300);
		Roughness->R = 0.6f;
		UMaterialEditingLibrary::ConnectMaterialProperty(Roughness, TEXT(""), MP_Roughness);
		if (Growth)
		{
			UMaterialExpressionWorldPosition* Here = Node<UMaterialExpressionWorldPosition>(Material, -1100, 900);
			Here->WorldPositionShaderOffset = WPT_ExcludeAllShaderOffsets;
			UMaterialExpressionCameraPositionWS* Eye = Node<UMaterialExpressionCameraPositionWS>(Material, -1100, 1000);
			UMaterialExpressionTextureSample* GrowthAt = Node<UMaterialExpressionTextureSample>(Material, -900, 1300);
			GrowthAt->Texture = Growth;
			GrowthAt->SamplerType = SAMPLERTYPE_LinearColor;
			GrowthAt->Coordinates.Connect(0, Coords);
			GrowthAt->MipValueMode = TMVM_MipLevel;
			GrowthAt->ConstMipValue = 0;
			UMaterialExpressionTextureSample* ConditionAt = Node<UMaterialExpressionTextureSample>(Material, -900, 1400);
			ConditionAt->Texture = Variety.Name == FName(TEXT("near")) && NearCondition ? NearCondition : (Condition ? Condition : Growth);
			ConditionAt->SamplerType = SAMPLERTYPE_LinearColor;
			ConditionAt->Coordinates.Connect(0, RootCoords);
			ConditionAt->MipValueMode = TMVM_MipLevel;
			ConditionAt->ConstMipValue = 0;
			UMaterialExpressionTextureSample* DeadAt = Node<UMaterialExpressionTextureSample>(Material, -650, 1550);
			DeadAt->Texture = Lawn.DeadMasks ? Lawn.DeadMasks : Growth;
			DeadAt->SamplerType = SAMPLERTYPE_LinearColor;
			DeadAt->SamplerSource = SSM_Wrap_WorldGroupSettings;
			DeadAt->Coordinates.Connect(0, TileCoords(BladeRoot, Lawn.RepeatCm, 1550));
			DeadAt->MipValueMode = TMVM_MipLevel;
			DeadAt->ConstMipValue = 0;
			UMaterialExpressionCustom* Offset = Node<UMaterialExpressionCustom>(Material, -200, 1050);
			Offset->OutputType = CMOT_Float3;
			const auto Input = [&](const TCHAR* Name, UMaterialExpression* Expression, int32 OutputIndex = 0)
			{
				FCustomInput& In = Offset->Inputs.AddDefaulted_GetRef();
				In.InputName = Name;
				In.Input.Connect(OutputIndex, Expression);
			};
			Offset->Inputs.Empty();
			Input(TEXT("Here"), Here);
			Input(TEXT("Root"), Root);
			Input(TEXT("BladeRoot"), BladeRoot);
			Input(TEXT("Eye"), Eye);
			Input(TEXT("Growth"), GrowthAt);
			Input(TEXT("Condition"), ConditionAt);
			Input(TEXT("DeadMasks"), DeadAt);
			Input(TEXT("Along"), Along);
			Input(TEXT("Random"), Random);
			Input(TEXT("Seed"), BlueUv);
			Input(TEXT("Time"), Node<UMaterialExpressionTime>(Material, -1100, 1500));
			FString Fade = Variety.Name == FName(TEXT("near"))
				? FString::Printf(TEXT("1-smoothstep(%.3f,%.3f,distance(Root,Eye))"), float(Variety.StartCullCm), float(Variety.EndCullCm))
				: Variety.AppearFullCm > Variety.AppearFromCm
				? FString::Printf(TEXT("saturate((distance(Here, Eye) - %.3f) / %.3f)"), Variety.AppearFromCm, Variety.AppearFullCm - Variety.AppearFromCm)
				: TEXT("1.0");
			float SteepFadeEndCm = float(Variety.EndCullCm);
			for (const FTuftVariety& Clump : Manifest.Turf.Varieties)
			{
				if (Clump.Name == FName(TEXT("clump")) && Clump.AppearFullCm > Variety.StartCullCm && Clump.AppearFullCm < Variety.EndCullCm) SteepFadeEndCm = Clump.AppearFullCm;
			}
			if (Variety.Name == FName(TEXT("near")) && Manifest.Turf.GrazingViewSineEnd > Manifest.Turf.GrazingViewSineStart
				&& SteepFadeEndCm < Variety.EndCullCm)
			{
				UMaterialExpressionConstant3Vector* LocalUp = Node<UMaterialExpressionConstant3Vector>(Material, -1500, 1700);
				LocalUp->Constant = FLinearColor(0, 0, 1);
				UMaterialExpressionTransformPosition* UpPoint = Node<UMaterialExpressionTransformPosition>(Material, -1300, 1700);
				UpPoint->Input.Connect(0, LocalUp);
				UpPoint->TransformSourceType = TRANSFORMPOSSOURCE_Instance;
				UpPoint->TransformType = TRANSFORMPOSSOURCE_World;
				UMaterialExpressionSubtract* SurfaceUp = Node<UMaterialExpressionSubtract>(Material, -1100, 1700);
				SurfaceUp->A.Connect(0, UpPoint);
				SurfaceUp->B.Connect(0, Root);
				Input(TEXT("SurfaceUp"), SurfaceUp);
				Fade = FString::Printf(TEXT("lerp(1-smoothstep(%.3f,%.3f,reach),sqrt(saturate(1-smoothstep(%.3f,%.3f,reach))),1-smoothstep(%.6f,%.6f,saturate(dot(normalize(SurfaceUp),(Eye-Root)/max(reach,1)))))"),
					float(Variety.StartCullCm), SteepFadeEndCm, SteepFadeEndCm, float(Variety.EndCullCm),
					Manifest.Turf.GrazingViewSineStart, Manifest.Turf.GrazingViewSineEnd);
			}
			const FString StatureSpread = Variety.Name == FName(TEXT("broadleaf"))
				? TEXT("lerp(0.75,1.25,Random)")
				: TEXT("lerp(0.85,1.2,frac(Seed.g+Random*1.61803399))");
			FString WornShape;
			if (Condition && Lawn.DeadMasks && !Manifest.Turf.FieldMix.IsEmpty() && Variety.Name != FName(TEXT("broadleaf")))
			{
				WornShape = FString::Printf(TEXT("float dead=lerp(lerp(DeadMasks.r,DeadMasks.g,Condition.r),DeadMasks.b,Condition.g); float close=1-smoothstep(%.3f,%.3f,reach); stature*=lerp(1,lerp(1,%.6f,Condition.r*dead),close);\n"), Manifest.Turf.CalibrationFadeStartCm, Manifest.Turf.CalibrationFadeEndCm, Manifest.Turf.DryHeightRatio);
				if (Variety.Name == FName(TEXT("tall"))) WornShape += FString::Printf(TEXT("stature*=lerp(1,%.6f,Condition.g*close);\n"), Manifest.Turf.EdgeMowingHeightRatio);
			}
			Offset->Code = TEXT("float reach=distance(Root,Eye); float fade = ") + Fade + TEXT("; float spread = ") + StatureSpread + TEXT(R"(;
float2 p = Root.xy;
float relief = 0.65*sin(p.x*0.027+p.y*0.013)*sin(p.y*0.039-p.x*0.011);
float sway=0;
[branch] if(reach < 2200) {
  float gust=0.55+0.25*sin(dot(p,float2(0.0008,0.0013))-Time*0.71)+0.2*sin(dot(p,float2(0.0031,-0.0017))+Time*1.13);
  sway=sin(dot(p,float2(0.012,0.009))-Time*2.3)*gust*(1-smoothstep(1200,2200,reach));
}
float tip = Along.r*Along.r;
float bendAngle=6.2831853*frac(Seed.g*7.13+Random);
float2 lean=lerp(0.25,3.0,frac(Seed.g*17.31+Random*0.61803399))*float2(cos(bendAngle),sin(bendAngle));
float stature=clamp(Growth.b*2*spread,0.45,1.8);
)") + WornShape + TEXT(R"(
return ((float3((float2(1.6,0.65)*sway+lean)*tip,0) + float3(0,0,(Here.z-BladeRoot.z)*(stature-1)+relief))*fade + (Root-Here)*(1-fade))
)") + (Variety.Name == FName(TEXT("near")) ? TEXT(";\n") : TEXT("*(1-smoothstep(2200,2500,reach));\n"));
			UMaterialExpression* FinalOffset = Offset;
			if (Variety.Name == FName(TEXT("near")) && (FallbackWeights || StreetscapeMask))
			{
				UMaterialExpressionCustom* ClipRoot = Node<UMaterialExpressionCustom>(Material, 100, 1600);
				ClipRoot->OutputType = CMOT_Float3;
				ClipRoot->Inputs.Empty();
				for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Root"), Root),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Here"), Here),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Offset"), Offset)})
				{
					FCustomInput& In = ClipRoot->Inputs.AddDefaulted_GetRef();
					In.InputName = Pair.Key;
					In.Input.Connect(0, Pair.Value);
				}
				FString Allowed = TEXT("true");
				if (FallbackWeights)
				{
					FCustomInput& Weights = ClipRoot->Inputs.AddDefaulted_GetRef();
					Weights.InputName = TEXT("Weights");
					Weights.Input.Connect(0, NearSurfaceWeights(Material, RootCoords, RootBoundary, FallbackWeights, Manifest));
					Allowed = TEXT("Weights.r>0.5");
				}
				if (StreetscapeMask)
				{
					auto* Mask = Node<UMaterialExpressionTextureSample>(Material, -900, 1800);
					Mask->Texture = StreetscapeMask;
					Mask->SamplerType = SAMPLERTYPE_LinearGrayscale;
					Mask->Coordinates.Connect(0, RootCoords);
					Mask->MipValueMode = TMVM_MipLevel;
					Mask->ConstMipValue = 0;
					FCustomInput& Street = ClipRoot->Inputs.AddDefaulted_GetRef();
					Street.InputName = TEXT("Street");
					Street.Input.Connect(1, Mask);
					Allowed += TEXT(" && Street>0.5");
				}
				ClipRoot->Code = TEXT("return ") + Allowed + TEXT(" ? Offset : Root-Here-float3(0,0,5);");
				FinalOffset = ClipRoot;
			}
			UMaterialEditingLibrary::ConnectMaterialProperty(FinalOffset, TEXT(""), MP_WorldPositionOffset);
		}

		UMaterialEditingLibrary::RecompileMaterial(Material);
		return Material;
	}

	/**
	 * The ground: per class a scanned material, blended where classes meet. Evidence sets the colour that varies
	 * over tens of metres (the macro colour map times the fitted albedo scale) and, when the build has one, what the
	 * photo shows finer than that (the ratio map: rows, tracks, markings, patches). The scan adds everything finer
	 * still: its colour divided by its own mean, so it never shifts the colour. Close scan maps use the same
	 * physical coordinates; distant colour mixes scales or offsets to hide repeats. The class weights are cut to a sharp
	 * edge where they cross one half, so an edge is as crisp as the photo's rather than as wide as a weightmap texel.
	 */
	UMaterial* MakeGroundMaterial(UTexture2D* Macro, UTexture2D* Ratio, UTexture2D* Survey, UTexture2D* OrthoMasks, UTexture2D* OrthoColour, UTexture2D* FallbackWeights, UTexture2D* Grain, const FLawnTextures& Lawn, UTexture2D* RootBoundary, UTexture2D* RootFallback, UTexture2D* StreetscapeMask, UTexture2D* ProcfillGrowth, UTexture2D* ProcfillDebug, const FManifest& Manifest, UTexture2D* Detail, UTexture2D* Growth, int32 Quads, double QuadCm, float AlbedoScale,
		const TArray<FLayer>& Layers, const TArray<ULandscapeGrassType*>& GrassTypes, TArray<UPackage*>& Packages)
	{
		UMaterial* Material = NewAsset<UMaterial>(TEXT("M_Ground"), Packages);
		UMaterialExpressionWorldPosition* GroundPosition = Node<UMaterialExpressionWorldPosition>(Material, -1500, 300);
		GroundPosition->WorldPositionShaderOffset = WPT_ExcludeAllShaderOffsets;
		UMaterialExpressionCameraPositionWS* GroundEye = Node<UMaterialExpressionCameraPositionWS>(Material, -1500, 400);
		UMaterialExpression* LawnBlend = LawnFarBlend(Material, GroundPosition, GroundEye, Node<UMaterialExpressionVertexNormalWS>(Material, -1500, 500), Manifest.Turf);
		UMaterialExpressionCustom* PhotoShare = Node<UMaterialExpressionCustom>(Material, -1300, 200);
		PhotoShare->OutputType = CMOT_Float1;
		PhotoShare->Inputs.Empty();
		FCustomInput& PhotoPosition = PhotoShare->Inputs.AddDefaulted_GetRef();
		PhotoPosition.InputName = TEXT("Here");
		PhotoPosition.Input.Connect(0, GroundPosition);
		FCustomInput& PhotoCamera = PhotoShare->Inputs.AddDefaulted_GetRef();
		PhotoCamera.InputName = TEXT("Eye");
		PhotoCamera.Input.Connect(0, GroundEye);
		PhotoShare->Code = TEXT("return lerp(0.15,1.0,smoothstep(2000,10000,distance(Here,Eye)));");
		UMaterialExpressionMultiply* MacroAlbedo = Node<UMaterialExpressionMultiply>(Material, -700, 0);
		MacroAlbedo->A.Connect(0, Sample(Material, Macro, Quads, SAMPLERTYPE_Color, 0));
		MacroAlbedo->ConstB = AlbedoScale;
		UMaterialExpressionLandscapeLayerCoords* TileCoords = Node<UMaterialExpressionLandscapeLayerCoords>(Material, -1000, -750);
		TileCoords->MappingScale = float(Quads);
		UMaterialExpression* Base = MacroAlbedo;
		// 1 inside the survey's footprint box, 0 outside: the survey's ratio replaces the imagery's there, and the grain,
		// which is the survey's own fine texture at another place, is not laid over it.
		UMaterialExpression* InSurvey = nullptr;
		if (Ratio)
		{
			// Encoded 8-bit value v in 0..1 is a power of two: 2 ^ (range * (255 v - zero) / zero).
			UMaterialExpressionMultiply* Scaled = Node<UMaterialExpressionMultiply>(Material, -1000, -300);
			Scaled->A.Connect(0, Sample(Material, Ratio, Quads, SAMPLERTYPE_LinearColor, -300));
			Scaled->ConstB = float(Manifest.RatioLog2Range * 255.0 / Manifest.RatioZero);
			UMaterialExpressionAdd* Exponent = Node<UMaterialExpressionAdd>(Material, -900, -300);
			Exponent->A.Connect(0, Scaled);
			Exponent->ConstB = float(-Manifest.RatioLog2Range);
			UMaterialExpressionConstant* Two = Node<UMaterialExpressionConstant>(Material, -900, -400);
			Two->R = 2.f;
			UMaterialExpressionPower* Fine = Node<UMaterialExpressionPower>(Material, -800, -300);
			Fine->Base.Connect(0, Two);
			Fine->Exponent.Connect(0, Exponent);
			UMaterialExpression* FineUsed = Fine;
			if (Survey)
			{
				// The file's place in the tile: u runs north and v east, as the landscape's own coordinates do.
				UMaterialExpressionLandscapeLayerCoords* TileUv = Node<UMaterialExpressionLandscapeLayerCoords>(Material, -1300, -1200);
				TileUv->MappingScale = float(Quads);
				const auto Axis = [&](bool bNorth, int32 Y)
				{
					UMaterialExpressionComponentMask* One = Node<UMaterialExpressionComponentMask>(Material, -1200, Y);
					One->Input.Connect(0, TileUv);
					One->R = bNorth;
					One->G = !bNorth;
					One->B = false;
					One->A = false;
					const double TileM = Manifest.TileSizeCm / 100;
					const double Extent = bNorth ? Manifest.SurveyNorthM : Manifest.SurveyEastM;
					const double Start = bNorth ? Manifest.SurveySouthM : Manifest.SurveyWestM;
					UMaterialExpressionMultiply* Metres = Node<UMaterialExpressionMultiply>(Material, -1100, Y);
					Metres->A.Connect(0, One);
					Metres->ConstB = float(TileM / Extent);
					UMaterialExpressionAdd* Local = Node<UMaterialExpressionAdd>(Material, -1000, Y);
					Local->A.Connect(0, Metres);
					Local->ConstB = float(-Start / Extent);
					return Local;
				};
				UMaterialExpressionAdd* SurveyU = Axis(true, -1200);
				UMaterialExpressionAdd* SurveyV = Axis(false, -1300);
				UMaterialExpressionAppendVector* SurveyUv = Node<UMaterialExpressionAppendVector>(Material, -900, -1250);
				SurveyUv->A.Connect(0, SurveyU);
				SurveyUv->B.Connect(0, SurveyV);
				UMaterialExpressionTextureSample* SurveySample = Node<UMaterialExpressionTextureSample>(Material, -800, -1250);
				SurveySample->Texture = Survey;
				SurveySample->AutoSetSampleType();
				UMaterialExpression* SurveyCoords = PaddedUv(Material, SurveyUv, Survey, -1250);
				SurveySample->Coordinates.Connect(0, SurveyCoords);
				UMaterialExpressionCustom* FineGradients = Node<UMaterialExpressionCustom>(Material, -1100, -1650);
				FineGradients->OutputType = CMOT_Float4;
				FineGradients->Inputs.Empty();
				FCustomInput& Here = FineGradients->Inputs.AddDefaulted_GetRef();
				Here.InputName = TEXT("Here");
				Here.Input.Connect(0, GroundPosition);
				FCustomInput& Eye = FineGradients->Inputs.AddDefaulted_GetRef();
				Eye.InputName = TEXT("Eye");
				Eye.Input.Connect(0, GroundEye);
				FCustomInput& PhotoUv = FineGradients->Inputs.AddDefaulted_GetRef();
				PhotoUv.InputName = TEXT("UV");
				PhotoUv.Input.Connect(0, SurveyCoords);
				const double NorthUvM = Manifest.SurveyNorthM * FMath::RoundUpToPowerOfTwo(uint32(Survey->Source.GetSizeX())) / Survey->Source.GetSizeX();
				const double EastUvM = Manifest.SurveyEastM * FMath::RoundUpToPowerOfTwo(uint32(Survey->Source.GetSizeY())) / Survey->Source.GetSizeY();
				// Keep both footprint directions so the virtual texture can filter anisotropically at grazing angles.
				FineGradients->Code = FString::Printf(TEXT(R"(
float2 dx=ddx(UV), dy=ddy(UV), metres=float2(%.9f,%.9f);
float minimum=0.1*(1-smoothstep(300,1500,distance(Here,Eye)));
dx*=max(1,minimum/max(length(dx*metres),1e-8));
dy*=max(1,minimum/max(length(dy*metres),1e-8));
return float4(dx,dy);
)"), NorthUvM, EastUvM);
				UMaterialExpressionComponentMask* GradientX = Node<UMaterialExpressionComponentMask>(Material, -900, -1650);
				GradientX->Input.Connect(0, FineGradients);
				GradientX->R = true;
				GradientX->G = true;
				GradientX->B = false;
				GradientX->A = false;
				UMaterialExpressionComponentMask* GradientY = Node<UMaterialExpressionComponentMask>(Material, -900, -1750);
				GradientY->Input.Connect(0, FineGradients);
				GradientY->R = false;
				GradientY->G = false;
				GradientY->B = true;
				GradientY->A = true;
				SurveySample->MipValueMode = TMVM_Derivative;
				SurveySample->AutomaticViewMipBias = false;
				SurveySample->CoordinatesDX.Connect(0, GradientX);
				SurveySample->CoordinatesDY.Connect(0, GradientY);
				UMaterialExpressionMultiply* SurveyScaled = Node<UMaterialExpressionMultiply>(Material, -700, -1250);
				SurveyScaled->A.Connect(1, SurveySample);
				SurveyScaled->ConstB = float(Manifest.SurveyLog2Range * 255.0 / Manifest.SurveyZero);
				UMaterialExpressionAdd* SurveyExponent = Node<UMaterialExpressionAdd>(Material, -600, -1250);
				SurveyExponent->A.Connect(0, SurveyScaled);
				SurveyExponent->ConstB = float(-Manifest.SurveyLog2Range);
				UMaterialExpressionPower* SurveyFine = Node<UMaterialExpressionPower>(Material, -500, -1250);
				SurveyFine->Base.Connect(0, Two);
				UMaterialExpression* SurveyLog = SurveyExponent;
				if (Manifest.bSurveyWeighted)
				{
					UMaterialExpressionCustom* Restored = Node<UMaterialExpressionCustom>(Material, -550, -1850);
					Restored->OutputType = CMOT_Float1;
					Restored->Inputs.Empty();
					FCustomInput& Value = Restored->Inputs.AddDefaulted_GetRef();
					Value.InputName = TEXT("Value");
					Value.Input.Connect(0, SurveyExponent);
					FCustomInput& Weight = Restored->Inputs.AddDefaulted_GetRef();
					Weight.InputName = TEXT("Weight");
					Weight.Input.Connect(4, SurveySample);
					// Both channels share a texture footprint; rejected samples contribute neutral weighted log contrast.
					Restored->Code = FString::Printf(TEXT("return clamp(Value / max(Weight,1.0/255.0), -%.6f, %.6f);"),
						Manifest.SurveyLog2Range, Manifest.SurveyLog2Range);
					SurveyLog = Restored;
				}
				SurveyFine->Exponent.Connect(0, SurveyLog);
				// Inside when neither coordinate has left 0 to 1: the floor of each is zero.
				UMaterialExpressionFloor* FloorU = Node<UMaterialExpressionFloor>(Material, -800, -1400);
				FloorU->Input.Connect(0, SurveyU);
				UMaterialExpressionFloor* FloorV = Node<UMaterialExpressionFloor>(Material, -800, -1500);
				FloorV->Input.Connect(0, SurveyV);
				UMaterialExpressionAbs* AbsU = Node<UMaterialExpressionAbs>(Material, -700, -1400);
				AbsU->Input.Connect(0, FloorU);
				UMaterialExpressionAbs* AbsV = Node<UMaterialExpressionAbs>(Material, -700, -1500);
				AbsV->Input.Connect(0, FloorV);
				UMaterialExpressionAdd* Outside = Node<UMaterialExpressionAdd>(Material, -600, -1450);
				Outside->A.Connect(0, AbsU);
				Outside->B.Connect(0, AbsV);
				UMaterialExpressionOneMinus* Inner = Node<UMaterialExpressionOneMinus>(Material, -500, -1450);
				Inner->Input.Connect(0, Outside);
				UMaterialExpressionSaturate* Inside = Node<UMaterialExpressionSaturate>(Material, -400, -1450);
				Inside->Input.Connect(0, Inner);
				// Weighted files carry usable detail in alpha; legacy single-channel files reserve zero for missing pixels.
				UMaterialExpressionMultiply* Has = Node<UMaterialExpressionMultiply>(Material, -650, -1350);
				Has->A.Connect(Manifest.bSurveyWeighted ? 4 : 1, SurveySample);
				Has->ConstB = Manifest.bSurveyWeighted ? 1.f : 255.f;
				UMaterialExpressionSaturate* HasPixel = Node<UMaterialExpressionSaturate>(Material, -550, -1350);
				HasPixel->Input.Connect(0, Has);
				UMaterialExpressionMultiply* Covered = Node<UMaterialExpressionMultiply>(Material, -300, -1450);
				Covered->A.Connect(0, Inside);
				Covered->B.Connect(0, HasPixel);
				UMaterialExpression* Influence = Covered;
				if (OrthoColour)
				{
					UMaterialExpressionTextureSample* Edge = Node<UMaterialExpressionTextureSample>(Material, -650, -1550);
					Edge->Texture = OrthoColour;
					Edge->SamplerType = SAMPLERTYPE_Color;
					Edge->Coordinates.Connect(0, SurveyUv);
					UMaterialExpressionMultiply* Faded = Node<UMaterialExpressionMultiply>(Material, -300, -1550);
					Faded->A.Connect(0, Covered);
					Faded->B.Connect(4, Edge);
					Influence = Faded;
				}
				InSurvey = Influence;
				UMaterialExpressionLinearInterpolate* Replaced = Node<UMaterialExpressionLinearInterpolate>(Material, -450, -1250);
				Replaced->A.Connect(0, Fine);
				Replaced->B.Connect(0, SurveyFine);
				Replaced->Alpha.Connect(0, Influence);
				FineUsed = Replaced;
			}
			UMaterialExpressionLinearInterpolate* CloseFine = Node<UMaterialExpressionLinearInterpolate>(Material, -600, -100);
			CloseFine->ConstA = 1.f;
			CloseFine->B.Connect(0, FineUsed);
			CloseFine->Alpha.Connect(0, PhotoShare);
			UMaterialExpressionMultiply* WithFine = Node<UMaterialExpressionMultiply>(Material, -600, 0);
			WithFine->A.Connect(0, MacroAlbedo);
			WithFine->B.Connect(0, CloseFine);
			Base = WithFine;
		}
		// Grass grain: two reads of the measured texture at different scales and turns, added in log space, so the
		// pattern does not repeat and the strength stays what was measured. 2 ^ (sum / root two) multiplies the base.
		UMaterialExpression* GrassBase = nullptr;
		if (Grain)
		{
			const auto LogRatio = [&](float QuadsPerRepeat, float Turn, int32 Y)
			{
				UMaterialExpressionMultiply* Scaled = Node<UMaterialExpressionMultiply>(Material, -1000, Y);
				Scaled->A.Connect(1, Sample(Material, Grain, QuadsPerRepeat, SAMPLERTYPE_LinearGrayscale, Y, Turn));
				Scaled->ConstB = float(Manifest.GrainLog2Range * 255.0 / Manifest.GrainZero);
				UMaterialExpressionAdd* Centred = Node<UMaterialExpressionAdd>(Material, -900, Y);
				Centred->A.Connect(0, Scaled);
				Centred->ConstB = float(-Manifest.GrainLog2Range);
				return Centred;
			};
			const float Repeat = float(Manifest.GrainRepeatCm / QuadCm);
			UMaterialExpressionAdd* Both = Node<UMaterialExpressionAdd>(Material, -850, -500);
			Both->A.Connect(0, LogRatio(Repeat, 0.f, -500));
			Both->B.Connect(0, LogRatio(Repeat * 0.61f, 37.f, -700));
			UMaterialExpressionMultiply* Joined = Node<UMaterialExpressionMultiply>(Material, -800, -500);
			Joined->A.Connect(0, Both);
			Joined->ConstB = 0.70710678f;
			// Nearer than one texel a pixel the texture is magnified and the grain a soft blotch: it fades down to a share.
			UMaterialExpressionWorldPosition* GrainPlace = Node<UMaterialExpressionWorldPosition>(Material, -1200, -900);
			UMaterialExpressionCameraPositionWS* GrainEye = Node<UMaterialExpressionCameraPositionWS>(Material, -1200, -800);
			UMaterialExpressionDistance* Away = Node<UMaterialExpressionDistance>(Material, -1050, -850);
			Away->A.Connect(0, GrainPlace);
			Away->B.Connect(0, GrainEye);
			UMaterialExpressionMultiply* Texels = Node<UMaterialExpressionMultiply>(Material, -950, -850);
			Texels->A.Connect(0, Away);
			Texels->ConstB = float(1.0 / Manifest.GrainSharpCm);
			UMaterialExpressionSaturate* Sharp = Node<UMaterialExpressionSaturate>(Material, -900, -850);
			Sharp->Input.Connect(0, Texels);
			UMaterialExpressionLinearInterpolate* Fade = Node<UMaterialExpressionLinearInterpolate>(Material, -850, -850);
			Fade->ConstA = float(Manifest.GrainNearShare);
			Fade->ConstB = 1.f;
			Fade->Alpha.Connect(0, Sharp);
			UMaterialExpressionMultiply* Faded = Node<UMaterialExpressionMultiply>(Material, -800, -550);
			Faded->A.Connect(0, Joined);
			Faded->B.Connect(0, Fade);
			UMaterialExpressionMultiply* CloseGrain = Node<UMaterialExpressionMultiply>(Material, -790, -650);
			CloseGrain->A.Connect(0, Faded);
			CloseGrain->B.Connect(0, PhotoShare);
			UMaterialExpression* GrainStrength = CloseGrain;
			if (InSurvey)
			{
				UMaterialExpressionOneMinus* Outside = Node<UMaterialExpressionOneMinus>(Material, -900, -600);
				Outside->Input.Connect(0, InSurvey);
				UMaterialExpressionMultiply* Kept = Node<UMaterialExpressionMultiply>(Material, -780, -600);
				Kept->A.Connect(0, CloseGrain);
				Kept->B.Connect(0, Outside);
				GrainStrength = Kept;
			}
			// Three channels: a power takes the width of its base, and the exponent differs by band.
			UMaterialExpressionConstant3Vector* GrainTwo = Node<UMaterialExpressionConstant3Vector>(Material, -800, -600);
			GrainTwo->Constant = FLinearColor(2, 2, 2);
			// The grain is a colour: each band goes with the luminance by its own measured slope.
			UMaterialExpressionConstant3Vector* GrainTint = Node<UMaterialExpressionConstant3Vector>(Material, -800, -450);
			GrainTint->Constant = Manifest.GrainTint;
			UMaterialExpressionMultiply* GrainByBand = Node<UMaterialExpressionMultiply>(Material, -780, -500);
			GrainByBand->A.Connect(0, GrainStrength);
			GrainByBand->B.Connect(0, GrainTint);
			UMaterialExpressionPower* GrainPower = Node<UMaterialExpressionPower>(Material, -750, -500);
			GrainPower->Base.Connect(0, GrainTwo);
			GrainPower->Exponent.Connect(0, GrainByBand);
			UMaterialExpressionMultiply* WithGrain = Node<UMaterialExpressionMultiply>(Material, -650, -500);
			WithGrain->A.Connect(0, Base);
			WithGrain->B.Connect(0, GrainPower);
			GrassBase = WithGrain;
		}
		if (ProcfillGrowth)
		{
			UMaterialExpressionMultiply* Encoded = Node<UMaterialExpressionMultiply>(Material, -600, -1500);
			Encoded->A.Connect(4, Sample(Material, ProcfillGrowth, Quads, SAMPLERTYPE_LinearColor, -1500));
			Encoded->ConstB = 255.f / 127.f;
			UMaterialExpressionAdd* Exponent = Node<UMaterialExpressionAdd>(Material, -500, -1500);
			Exponent->A.Connect(0, Encoded);
			Exponent->ConstB = -1.f;
			UMaterialExpressionConstant* Two = Node<UMaterialExpressionConstant>(Material, -500, -1700);
			Two->R = 2.f;
			UMaterialExpressionPower* Ratio = Node<UMaterialExpressionPower>(Material, -400, -1500);
			Ratio->Base.Connect(0, Two);
			Ratio->Exponent.Connect(0, Exponent);
			const auto Overlay = [&](UMaterialExpression* Input)
			{
				UMaterialExpressionMultiply* Result = Node<UMaterialExpressionMultiply>(Material, -300, -1500);
				Result->A.Connect(0, Input);
				Result->B.Connect(0, Ratio);
				return Result;
			};
			Base = Overlay(Base);
			if (GrassBase) GrassBase = Overlay(GrassBase);
		}
		UMaterialExpressionTextureSample* MixNoise = Sample(Material, Detail, 1100.0 / QuadCm, SAMPLERTYPE_LinearGrayscale, 250);
		UMaterialExpressionCustom* ScanMix = Node<UMaterialExpressionCustom>(Material, -900, 350);
		ScanMix->OutputType = CMOT_Float1;
		ScanMix->Inputs.Empty();
		FCustomInput& MixPattern = ScanMix->Inputs.AddDefaulted_GetRef();
		MixPattern.InputName = TEXT("Pattern");
		MixPattern.Input.Connect(1, MixNoise);
		FCustomInput& MixPosition = ScanMix->Inputs.AddDefaulted_GetRef();
		MixPosition.InputName = TEXT("Here");
		MixPosition.Input.Connect(0, GroundPosition);
		FCustomInput& MixCamera = ScanMix->Inputs.AddDefaulted_GetRef();
		MixCamera.InputName = TEXT("Eye");
		MixCamera.Input.Connect(0, GroundEye);
		ScanMix->Code = TEXT("return Pattern*smoothstep(1500,3000,distance(Here,Eye));");
		const auto Mix = [&](UMaterialExpression* A, UMaterialExpression* B, int32 X, int32 Y)
		{
			UMaterialExpressionLinearInterpolate* Out = Node<UMaterialExpressionLinearInterpolate>(Material, X, Y);
			Out->A.Connect(0, A);
			Out->B.Connect(0, B);
			Out->Alpha.Connect(0, ScanMix);
			return Out;
		};
		const auto Combine = [&](UMaterialExpression* Sum, UMaterialExpression* Term, int32 X, int32 Y) -> UMaterialExpression*
		{
			if (!Sum)
			{
				return Term;
			}
			UMaterialExpressionAdd* Out = Node<UMaterialExpressionAdd>(Material, X, Y);
			Out->A.Connect(0, Sum);
			Out->B.Connect(0, Term);
			return Out;
		};
		UMaterialExpression* ColourSum = nullptr;
		UMaterialExpression* NormalSum = nullptr;
		UMaterialExpression* RoughSum = nullptr;
		UMaterialExpression* WeightSum = nullptr;
		UMaterialExpression* GrassSharp = nullptr;
		UMaterialExpression* GrassPlacement = nullptr;
		UMaterialExpression* GrassWeight = nullptr;
		UMaterialExpression* NativeMasks = nullptr;
		UMaterialExpression* NativeCoverage = nullptr;
		UMaterialExpression* NativeInfluence = nullptr;
		UMaterialExpressionTextureSample* NativeColour = nullptr;
		UMaterialExpressionTextureSample* OriginalWeights = FallbackWeights
			? Sample(Material, FallbackWeights, Quads, SAMPLERTYPE_LinearColor, 650) : nullptr;
		if (OrthoMasks)
		{
			UMaterialExpressionLandscapeLayerCoords* TileUv = Node<UMaterialExpressionLandscapeLayerCoords>(Material, -1500, 700);
			TileUv->MappingScale = float(Quads);
			UMaterialExpressionCustom* Uv = Node<UMaterialExpressionCustom>(Material, -1300, 700);
			Uv->OutputType = CMOT_Float2;
			Uv->Inputs.Empty();
			FCustomInput& Input = Uv->Inputs.AddDefaulted_GetRef();
			Input.InputName = TEXT("UV");
			Input.Input.Connect(0, TileUv);
			Uv->Code = FString::Printf(TEXT("return (UV*%.6f-float2(%.6f,%.6f))/float2(%.6f,%.6f);"),
				Manifest.TileSizeCm / 100, Manifest.OrthoSouthM, Manifest.OrthoWestM, Manifest.OrthoNorthM, Manifest.OrthoEastM);
			UMaterialExpressionTextureSample* Masks = Node<UMaterialExpressionTextureSample>(Material, -1100, 700);
			Masks->Texture = OrthoMasks;
			Masks->AutoSetSampleType();
			Masks->Coordinates.Connect(0, PaddedUv(Material, Uv, OrthoMasks, 700));
			NativeMasks = Masks;
			if (OrthoColour)
			{
				NativeColour = Node<UMaterialExpressionTextureSample>(Material, -1100, 800);
				NativeColour->Texture = OrthoColour;
				NativeColour->SamplerType = SAMPLERTYPE_Color;
				NativeColour->Coordinates.Connect(0, Uv);
			}
			UMaterialExpressionCustom* Coverage = Node<UMaterialExpressionCustom>(Material, -900, 700);
			Coverage->OutputType = CMOT_Float1;
			Coverage->Inputs.Empty();
			FCustomInput& At = Coverage->Inputs.AddDefaulted_GetRef();
			At.InputName = TEXT("UV");
			At.Input.Connect(0, Uv);
			FCustomInput& Shares = Coverage->Inputs.AddDefaulted_GetRef();
			Shares.InputName = TEXT("Masks");
			Shares.Input.Connect(0, Masks);
			Coverage->Code = TEXT("return all(UV>=0)&&all(UV<=1) ? saturate(dot(Masks.rgb,float3(1,1,1))) : 0;");
			NativeCoverage = Coverage;
			NativeInfluence = Coverage;
			if (NativeColour)
			{
				UMaterialExpressionMin* Faded = Node<UMaterialExpressionMin>(Material, -700, 800);
				Faded->A.Connect(0, Coverage);
				Faded->B.Connect(4, NativeColour);
				NativeInfluence = Faded;
			}
		}
		UMaterialExpression* NearWeights = RootFallback ? NearSurfaceWeights(Material, TileCoords, RootBoundary, RootFallback, Manifest) : nullptr;
		UMaterialExpressionCustom* DetailShare = Node<UMaterialExpressionCustom>(Material, -1200, 350);
		DetailShare->OutputType = CMOT_Float1;
		DetailShare->Inputs.Empty();
		FCustomInput& PositionInput = DetailShare->Inputs.AddDefaulted_GetRef();
		PositionInput.InputName = TEXT("Here");
		PositionInput.Input.Connect(0, GroundPosition);
		FCustomInput& EyeInput = DetailShare->Inputs.AddDefaulted_GetRef();
		EyeInput.InputName = TEXT("Eye");
		EyeInput.Input.Connect(0, GroundEye);
		DetailShare->Code = TEXT("return lerp(1.0,0.2,smoothstep(1500.0,10000.0,distance(Here,Eye)));");
		int32 Row = 0;
		for (const FLayer& Layer : Layers)
		{
			const float Repeat = float(Layer.Scan.SizeCm / QuadCm);
			const int32 Y = 1000 + Row * 1500;
			UMaterialExpression* ScanColour = nullptr;
			if (Layer.Name == GrassLayer)
			{
				UMaterialExpressionTextureSample* Near = Sample(Material, Layer.Colour, Repeat, SAMPLERTYPE_Color, Y);
				UMaterialExpressionTextureSample* Far = Sample(Material, Layer.Colour, Repeat * 2.3f, SAMPLERTYPE_Color, Y + 250, 31.f);
				ScanColour = Mix(Near, Far, -400, Y);
			}
			else
			{
				ScanColour = BombColour(Material, Layer.Colour, Repeat, GroundPosition, GroundEye, Y);
			}
			UMaterialExpressionConstant3Vector* Mean = Node<UMaterialExpressionConstant3Vector>(Material, -500, Y);
			Mean->Constant = Layer.Scan.MeanColour;
			UMaterialExpressionDivide* Structure = Node<UMaterialExpressionDivide>(Material, -300, Y);
			Structure->A.Connect(0, ScanColour);
			Structure->B.Connect(0, Mean);
			UMaterialExpressionCustom* TextureContrast = Node<UMaterialExpressionCustom>(Material, -300, Y + 75);
			TextureContrast->OutputType = CMOT_Float3;
			TextureContrast->Inputs.Empty();
			FCustomInput& ScanPattern = TextureContrast->Inputs.AddDefaulted_GetRef();
			ScanPattern.InputName = TEXT("Pattern");
			ScanPattern.Input.Connect(0, Structure);
			TextureContrast->Code = TEXT("return clamp(1+(Pattern-1)*1.6,0.2,2.0);");
			UMaterialExpressionLinearInterpolate* DetailAmount = Node<UMaterialExpressionLinearInterpolate>(Material, -250, Y + 50);
			DetailAmount->ConstA = 1.f;
			DetailAmount->B.Connect(0, TextureContrast);
			DetailAmount->Alpha.Connect(0, DetailShare);
			UMaterialExpressionMultiply* Albedo = Node<UMaterialExpressionMultiply>(Material, -200, Y);
			UMaterialExpression* LayerBase = Layer.Name == GrassLayer && GrassBase ? GrassBase : Base;
			if (!Survey && !OrthoColour)
			{
				// At close range the class supplies the finish; only a light tint comes from the aerial image.
				auto* ClassAlbedo = Node<UMaterialExpressionConstant3Vector>(Material, -600, Y - 200);
				ClassAlbedo->Constant = Layer.MeanColour;
				auto* Tinted = Node<UMaterialExpressionLinearInterpolate>(Material, -400, Y - 200);
				Tinted->A.Connect(0, ClassAlbedo);
				Tinted->B.Connect(0, LayerBase);
				Tinted->Alpha.Connect(0, PhotoShare);
				LayerBase = Tinted;
			}
			if (NativeColour && Layer.OrthoMean)
			{
				UMaterialExpressionConstant3Vector* PhotoMean = Node<UMaterialExpressionConstant3Vector>(Material, -600, Y - 300);
				PhotoMean->Constant = *Layer.OrthoMean;
				UMaterialExpressionCustom* Pattern = Node<UMaterialExpressionCustom>(Material, -450, Y - 300);
				Pattern->OutputType = CMOT_Float3;
				Pattern->Inputs.Empty();
				for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Base"), LayerBase),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Photo"), NativeColour),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Mean"), PhotoMean)})
				{
					FCustomInput& Input = Pattern->Inputs.AddDefaulted_GetRef();
					Input.InputName = Pair.Key;
					Input.Input.Connect(0, Pair.Value);
				}
				// Recolouring into the measured material space must not turn survey hue into extra brightness detail.
				Pattern->Code = TEXT("float3 luma=float3(0.2126,0.7152,0.0722); float3 tinted=Base*Photo/Mean; float target=saturate(dot(Base,luma)*dot(Photo,luma)/max(dot(Mean,luma),1e-4)); float energy=dot(tinted,luma); float3 colour=target+(tinted-energy)*(target/max(energy,1e-4)); float chroma=saturate((1-target)/max(max(colour.r,max(colour.g,colour.b))-target,1e-4)); return target+(colour-target)*chroma;");
				UMaterialExpressionMin* Covered = Node<UMaterialExpressionMin>(Material, -450, Y - 400);
				Covered->A.Connect(0, NativeCoverage);
				Covered->B.Connect(4, NativeColour);
				UMaterialExpressionLinearInterpolate* Applied = Node<UMaterialExpressionLinearInterpolate>(Material, -300, Y - 300);
				Applied->A.Connect(0, LayerBase);
				Applied->B.Connect(0, Pattern);
				Applied->Alpha.Connect(0, Covered);
				LayerBase = Applied;
			}
			Albedo->A.Connect(0, LayerBase);
			Albedo->B.Connect(0, DetailAmount);
			UMaterialExpression* SurfaceAlbedo = Albedo;
			if (Layer.Name == GrassLayer)
			{
				SurfaceAlbedo = LawnSurface(Material, Albedo, MacroAlbedo, Lawn, TileCoords, LawnBlend, Manifest);
			}

			UMaterialExpression* NormalNear = Sample(Material, Layer.Normal, Repeat, SAMPLERTYPE_Normal, Y + 500);
			if (Layer.Name == GrassLayer && !Manifest.Turf.FieldGreen.IsEmpty())
			{
				UMaterialExpressionTextureSample* LeafNormal = Sample(Material, Lawn.Normal, float(Lawn.RepeatCm / QuadCm), SAMPLERTYPE_Normal, Y + 550);
				UMaterialExpressionCustom* FadeNormal = Node<UMaterialExpressionCustom>(Material, -100, Y + 550);
				FadeNormal->OutputType = CMOT_Float3;
				for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Leaf"), LeafNormal),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Scan"), NormalNear),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("FarBlend"), LawnBlend)})
				{
					FCustomInput& Input = FadeNormal->Inputs.AddDefaulted_GetRef();
					Input.InputName = Pair.Key;
					Input.Input.Connect(0, Pair.Value);
				}
				FadeNormal->Code = TEXT("return normalize(lerp(Leaf,Scan,FarBlend));");
				NormalNear = FadeNormal;
			}
			UMaterialExpressionTextureSample* RoughNear = Sample(Material, Layer.Rough, Repeat, SAMPLERTYPE_LinearGrayscale, Y + 750);
			UMaterialExpressionTextureSample* RoughFar = Sample(Material, Layer.Rough, Repeat * 2.3f, SAMPLERTYPE_LinearGrayscale, Y + 1000, 31.f);
			UMaterialExpressionTextureSample* Relief = Sample(Material, Layer.Relief, Repeat, SAMPLERTYPE_LinearGrayscale, Y + 1250);

			// This class's weight, moved a little by its relief, cut to a sharp edge at one half.
			UMaterialExpressionLandscapeLayerSample* Weight = Node<UMaterialExpressionLandscapeLayerSample>(Material, 0, Y);
			Weight->ParameterName = Layer.Name;
			Weight->PreviewWeight = Row == 0 ? 1 : 0;
			UMaterialExpression* SurfaceWeight = Weight;
			if (NativeMasks && OriginalWeights && !Manifest.bProcfillSurfaceOverride)
			{
				UMaterialExpressionComponentMask* Own = Node<UMaterialExpressionComponentMask>(Material, -400, Y + 100);
				Own->Input.Connect(0, NativeMasks);
				Own->R = Layer.Name == GrassLayer;
				Own->G = Layer.Name == PavedLayer;
				Own->B = Layer.Name == SoilLayer;
				Own->A = false;
				UMaterialExpressionDivide* Share = Node<UMaterialExpressionDivide>(Material, -200, Y + 100);
				Share->A.Connect(0, Own);
				UMaterialExpressionAdd* SafeCoverage = Node<UMaterialExpressionAdd>(Material, -400, Y + 200);
				SafeCoverage->A.Connect(0, NativeCoverage);
				SafeCoverage->ConstB = 0.0001f;
				Share->B.Connect(0, SafeCoverage);
				UMaterialExpressionLinearInterpolate* Replace = Node<UMaterialExpressionLinearInterpolate>(Material, 0, Y + 100);
				UMaterialExpressionComponentMask* Original = Node<UMaterialExpressionComponentMask>(Material, -200, Y + 200);
				Original->Input.Connect(0, OriginalWeights);
				Original->R = Layer.Name == GrassLayer;
				Original->G = Layer.Name == PavedLayer;
				Original->B = Layer.Name == SoilLayer;
				Original->A = false;
				Replace->A.Connect(0, Original);
				Replace->B.Connect(0, Share);
				Replace->Alpha.Connect(0, NativeInfluence);
				SurfaceWeight = Replace;
			}

			UMaterialExpressionMultiply* ReliefShift = Node<UMaterialExpressionMultiply>(Material, 0, Y + 100);
			ReliefShift->A.Connect(0, Relief);
			ReliefShift->ConstB = ReliefInfluence;
			const auto Sharpen = [&](UMaterialExpression* Input, float Width, int32 X)
			{
				UMaterialExpressionAdd* Lifted = Node<UMaterialExpressionAdd>(Material, X, Y);
				Lifted->A.Connect(0, Input);
				Lifted->B.Connect(0, ReliefShift);
				UMaterialExpressionAdd* Centred = Node<UMaterialExpressionAdd>(Material, X + 50, Y);
				Centred->A.Connect(0, Lifted);
				Centred->ConstB = -ReliefInfluence / 2;
				UMaterialExpressionSmoothStep* Cut = Node<UMaterialExpressionSmoothStep>(Material, X + 100, Y);
				Cut->Value.Connect(0, Centred);
				Cut->ConstMin = 0.5f - Width;
				Cut->ConstMax = 0.5f + Width;
				return Cut;
			};
			UMaterialExpression* Cut = Sharpen(SurfaceWeight, EdgeSharpness, 100);

			// A little of the plain weight keeps the sum above zero where no class reaches one half.
			UMaterialExpressionMultiply* Floor = Node<UMaterialExpressionMultiply>(Material, 200, Y + 100);
			Floor->A.Connect(0, SurfaceWeight);
			Floor->ConstB = 0.001f;
			UMaterialExpressionAdd* Sharp = Node<UMaterialExpressionAdd>(Material, 250, Y);
			Sharp->A.Connect(0, Cut);
			Sharp->B.Connect(0, Floor);
			UMaterialExpression* Composed = Sharp;
			if (NearWeights)
			{
				UMaterialExpressionCustom* Boundary = Node<UMaterialExpressionCustom>(Material, 300, Y + 200);
				Boundary->OutputType = CMOT_Float1;
				Boundary->Inputs.Empty();
				for (const auto& Pair : {TPair<const TCHAR*, UMaterialExpression*>(TEXT("Near"), NearWeights), TPair<const TCHAR*, UMaterialExpression*>(TEXT("Far"), Sharp),
					TPair<const TCHAR*, UMaterialExpression*>(TEXT("Here"), GroundPosition), TPair<const TCHAR*, UMaterialExpression*>(TEXT("Eye"), GroundEye)})
				{
					FCustomInput& Input = Boundary->Inputs.AddDefaulted_GetRef();
					Input.InputName = Pair.Key;
					Input.Input.Connect(0, Pair.Value);
				}
				const TCHAR* Channel = Layer.Name == GrassLayer ? TEXT("r") : Layer.Name == PavedLayer ? TEXT("g") : TEXT("b");
				// Reserve the shared grass-majority boundary, then partition its complement between paving and soil.
				Boundary->Code = FString::Printf(TEXT("float grass=smoothstep(0.495,0.505,Near.r); float paved=smoothstep(0.495,0.505,Near.g/max(Near.g+Near.b,0.0001)); float3 weights=float3(grass,(1-grass)*paved,(1-grass)*(1-paved)); return lerp(weights.%s,Far,smoothstep(1500,3000,distance(Here,Eye)));"), Channel);
				Composed = Boundary;
			}

			const auto Weighted = [&](UMaterialExpression* Input, int32 X)
			{
				UMaterialExpressionMultiply* Out = Node<UMaterialExpressionMultiply>(Material, X, Y);
				Out->A.Connect(0, Input);
				Out->B.Connect(0, Composed);
				return Out;
			};
			ColourSum = Combine(ColourSum, Weighted(SurfaceAlbedo, 300), 350, Y);
			NormalSum = Combine(NormalSum, Weighted(NormalNear, 300), 350, Y + 300);
			RoughSum = Combine(RoughSum, Weighted(Mix(RoughNear, RoughFar, -400, Y + 900), 300), 350, Y + 600);
			WeightSum = Combine(WeightSum, Composed, 350, Y + 900);
			if (Layer.Name == GrassLayer)
			{
				GrassSharp = NearWeights ? Composed : Cut;
				GrassWeight = Weight;
				// Placement uses the imported native-blended weights without virtual-texture sampling in the grass pass.
				UMaterialExpressionCustom* Majority = Node<UMaterialExpressionCustom>(Material, 1500, Y);
				Majority->OutputType = CMOT_Float1;
				FCustomInput& Support = Majority->Inputs.AddDefaulted_GetRef();
				Support.InputName = TEXT("Weight");
				Support.Input.Connect(0, Weight);
				Majority->Code = TEXT("return Weight > 0.5 ? 1 : 0;");
				GrassPlacement = Majority;
			}
			++Row;
		}
		UMaterialExpressionAdd* SafeSum = Node<UMaterialExpressionAdd>(Material, 450, 900);
		SafeSum->A.Connect(0, WeightSum);
		SafeSum->ConstB = 1e-4f;
		UMaterialExpressionDivide* Colour = Node<UMaterialExpressionDivide>(Material, 500, 0);
		Colour->A.Connect(0, ColourSum);
		Colour->B.Connect(0, SafeSum);
		UMaterialExpressionDivide* Normal = Node<UMaterialExpressionDivide>(Material, 500, 300);
		Normal->A.Connect(0, NormalSum);
		Normal->B.Connect(0, SafeSum);
		UMaterialExpressionDivide* Rough = Node<UMaterialExpressionDivide>(Material, 500, 600);
		Rough->A.Connect(0, RoughSum);
		Rough->B.Connect(0, SafeSum);
		if (!GrassTypes.IsEmpty())
		{
			UMaterialExpressionTextureSample* GrowthAt = Sample(Material, Growth, Quads, SAMPLERTYPE_LinearColor, 900);
			UMaterialExpressionLandscapeGrassOutput* Output = Node<UMaterialExpressionLandscapeGrassOutput>(Material, 300, 900);
			Output->GrassTypes.Empty();
			UMaterialExpressionTextureSample* StreetscapeAllowed = nullptr;
			if (StreetscapeMask)
			{
				StreetscapeAllowed = Sample(Material, StreetscapeMask, Quads, SAMPLERTYPE_LinearGrayscale, 1100);
				auto* Allowed = Node<UMaterialExpressionMultiply>(Material, 200, 1000);
				Allowed->A.Connect(0, GrassPlacement);
				Allowed->B.Connect(1, StreetscapeAllowed);
				GrassPlacement = Allowed;
			}
			for (int32 Index = 0; Index < GrassTypes.Num(); ++Index)
			{
				const bool bTall = Manifest.Turf.Varieties[Index].Name == FName(TEXT("tall"));
				UMaterialExpressionMultiply* Density = Node<UMaterialExpressionMultiply>(Material, 100, 900 + Index * 100);
				Density->A.Connect(0, GrassPlacement);
				UMaterialExpressionCustom* Support = Node<UMaterialExpressionCustom>(Material, 0, 900 + Index * 100);
				Support->OutputType = CMOT_Float1;
				Support->Inputs.Empty();
				FCustomInput& GrowthInput = Support->Inputs.AddDefaulted_GetRef();
				GrowthInput.InputName = TEXT("Growth");
				GrowthInput.Input.Connect(0, GrowthAt);
				// Bilinear samples between a supported cell and an excluded cell must not regrow partial tufts.
				Support->Code = bTall ? TEXT("return Growth.g * step(0.999, Growth.r);") : TEXT("return step(0.999, Growth.r);");
				if (Manifest.Turf.Varieties[Index].Name == FName(TEXT("near")) && RootFallback)
				{
					if (NearWeights)
					{
						UMaterialExpressionCustom* NearPlacement = Node<UMaterialExpressionCustom>(Material, -100, 900 + Index * 100);
						NearPlacement->OutputType = CMOT_Float1;
						NearPlacement->Inputs.Empty();
						FCustomInput& WeightInput = NearPlacement->Inputs.AddDefaulted_GetRef();
						WeightInput.InputName = TEXT("Weights");
						WeightInput.Input.Connect(0, NearWeights);
						// Grass maps interpolate vertex weights. Expand tuft eligibility, while individual roots use the true boundary.
						const FTuftVariety& Near = Manifest.Turf.Varieties[Index];
						const double PadUv = (QuadCm + double(Near.RadiusCm) * Near.ScaleMax) / Manifest.TileSizeCm;
						FString Eligible = TEXT("Weights.r");
						for (int32 Y = -1; Y <= 1; ++Y)
						{
							for (int32 X = -1; X <= 1; ++X)
							{
								if (X == 0 && Y == 0) continue;
								UMaterialExpressionCustom* NeighbourUv = Node<UMaterialExpressionCustom>(Material, -300, 1000);
								NeighbourUv->OutputType = CMOT_Float2;
								NeighbourUv->Inputs.Empty();
								FCustomInput& UvInput = NeighbourUv->Inputs.AddDefaulted_GetRef();
								UvInput.InputName = TEXT("UV");
								UvInput.Input.Connect(0, TileCoords);
								NeighbourUv->Code = FString::Printf(TEXT("return UV+float2(%.12f,%.12f);"), X * PadUv, Y * PadUv);
								FCustomInput& Neighbour = NearPlacement->Inputs.AddDefaulted_GetRef();
								Neighbour.InputName = FName(*FString::Printf(TEXT("Neighbour%d"), NearPlacement->Inputs.Num()));
								Neighbour.Input.Connect(0, NearSurfaceWeights(Material, NeighbourUv, RootBoundary, RootFallback, Manifest));
								Eligible = FString::Printf(TEXT("max(%s,%s.r)"), *Eligible, *Neighbour.InputName.ToString());
							}
						}
						NearPlacement->Code = FString::Printf(TEXT("return %s>0.5 ? 1 : 0;"), *Eligible);
						if (StreetscapeAllowed)
						{
							// Near placement replaces GrassPlacement, so it must keep the streetscape exclusion.
							auto* NearAllowed = Node<UMaterialExpressionMultiply>(Material, -50, 900 + Index * 100);
							NearAllowed->A.Connect(0, NearPlacement);
							NearAllowed->B.Connect(1, StreetscapeAllowed);
							Density->A.Connect(0, NearAllowed);
						}
						else Density->A.Connect(0, NearPlacement);
					}
					// Individual roots clip the near layer; whole-tuft clearance remains for distant varieties.
					Density->ConstB = 1;
				}
				else Density->B.Connect(0, Support);
				FGrassInput& Input = Output->GrassTypes.AddDefaulted_GetRef();
				Input.Name = Manifest.Turf.Varieties[Index].Name;
				Input.GrassType = GrassTypes[Index];
				Input.Input.Connect(0, Density);
			}
		}

		UMaterialEditingLibrary::ConnectMaterialProperty(Colour, TEXT(""), MP_BaseColor);
		if (ProcfillDebug && Manifest.bProcfillDebugView)
		{
			Material->SetShadingModel(MSM_Unlit);
			UMaterialExpressionDivide* Visible = Node<UMaterialExpressionDivide>(Material, -1000, -1500);
			Visible->A.Connect(0, Sample(Material, ProcfillDebug, Quads, SAMPLERTYPE_LinearColor, -1500));
			Visible->B.Connect(0, Node<UMaterialExpressionEyeAdaptation>(Material, -1200, -1700));
			UMaterialEditingLibrary::ConnectMaterialProperty(Visible, TEXT(""), MP_EmissiveColor);
		}
		UMaterialEditingLibrary::ConnectMaterialProperty(Normal, TEXT(""), MP_Normal);
		UMaterialEditingLibrary::ConnectMaterialProperty(Rough, TEXT(""), MP_Roughness);
		if (GrassSharp)
		{
			UMaterialExpressionCustom* UnevenNormal = Node<UMaterialExpressionCustom>(Material, 500, 1000);
			UnevenNormal->OutputType = CMOT_Float3;
			UnevenNormal->Inputs.Empty();
			const auto NormalInput = [&](const TCHAR* Name, UMaterialExpression* Value)
			{
				FCustomInput& Input = UnevenNormal->Inputs.AddDefaulted_GetRef();
				Input.InputName = Name;
				Input.Input.Connect(0, Value);
			};
			NormalInput(TEXT("Here"), GroundPosition);
			NormalInput(TEXT("Eye"), GroundEye);
			NormalInput(TEXT("ScanNormal"), Normal);
			NormalInput(TEXT("Grass"), GrassSharp);
			UnevenNormal->Code = TEXT(R"(
float a=Here.x*0.027+Here.y*0.013, b=Here.y*0.039-Here.x*0.011;
float2 slope=0.65*float2(0.027*cos(a)*sin(b)-0.011*sin(a)*cos(b),0.013*cos(a)*sin(b)+0.039*sin(a)*cos(b));
float close=1-smoothstep(600,1800,distance(Here,Eye));
return normalize(float3(ScanNormal.xy*lerp(1,1.8,close)-slope*Grass,ScanNormal.z));
)");
			UMaterialEditingLibrary::ConnectMaterialProperty(UnevenNormal, TEXT(""), MP_Normal);
			UMaterialExpressionCustom* Relief = Node<UMaterialExpressionCustom>(Material, 500, 1100);
			Relief->OutputType = CMOT_Float3;
			Relief->Inputs.Empty();
			FCustomInput& Place = Relief->Inputs.AddDefaulted_GetRef();
			Place.InputName = TEXT("Here");
			Place.Input.Connect(0, GroundPosition);
			FCustomInput& Grass = Relief->Inputs.AddDefaulted_GetRef();
			Grass.InputName = TEXT("Grass");
			Grass.Input.Connect(0, GrassWeight);
			Relief->Code = TEXT("return float3(0,0,Grass*0.65*sin(Here.x*0.027+Here.y*0.013)*sin(Here.y*0.039-Here.x*0.011));");
			UMaterialEditingLibrary::ConnectMaterialProperty(Relief, TEXT(""), MP_WorldPositionOffset);
		}
		UMaterialEditingLibrary::RecompileMaterial(Material);
		return Material;
	}

	/** Decode a surface's heightmap and colour map. False, with a logged reason, when either is unusable. */
	bool DecodeSurface(const FManifest& Manifest, const FSurface& Surface, TArray64<uint8>& HeightBytes, TArray64<uint8>& ColourBytes, FIntPoint& ColourSize)
	{
		int32 Width = 0, Height = 0;
		if (!DecodePng(Manifest.Directory / Surface.HeightmapFile, ERGBFormat::Gray, 16, HeightBytes, Width, Height) || Width != Surface.Vertices ||
			Height != Surface.Vertices)
		{
			UE_LOG(LogEnvGen, Error, TEXT("%s is not a %dx%d 16-bit grey PNG"), *Surface.HeightmapFile, Surface.Vertices, Surface.Vertices);
			return false;
		}
		if (!DecodePng(Manifest.Directory / Surface.ColourFile, ERGBFormat::BGRA, 8, ColourBytes, ColourSize.X, ColourSize.Y))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Surface.ColourFile);
			return false;
		}
		return true;
	}

	/** Import one surface as a Landscape, painted with the layers' weightmaps. */
	ALandscape* ImportLandscape(UWorld* World, const TCHAR* Label, const FSurface& Surface, const TArray64<uint8>& HeightBytes, UMaterial* Material, int32 Stencil,
		const TArray<FLayer>& Layers)
	{
		const int32 Vertices = Surface.Vertices;
		TArray<uint16> Heights;
		Heights.SetNumUninitialized(Vertices * Vertices);
		FMemory::Memcpy(Heights.GetData(), HeightBytes.GetData(), Heights.Num() * sizeof(uint16));

		TMap<FGuid, TArray<uint16>> HeightsPerLayer;
		HeightsPerLayer.Add(FGuid(), MoveTemp(Heights));
		TMap<FGuid, TArray<FLandscapeImportLayerInfo>> WeightsPerLayer;
		TArray<FLandscapeImportLayerInfo>& Weights = WeightsPerLayer.Add(FGuid());

		ALandscape* Landscape = World->SpawnActor<ALandscape>(Surface.LocationCm, FRotator::ZeroRotator);
		Landscape->SetActorLabel(Label);
		Landscape->SetActorRelativeScale3D(Surface.Scale);
		Landscape->LandscapeMaterial = Material;
		Landscape->bRenderCustomDepth = true;
		Landscape->CustomDepthStencilValue = Stencil;
		for (const FLayer& Layer : Layers)
		{
			FLandscapeImportLayerInfo& Painted = Weights.Emplace_GetRef(Layer.Name);
			Painted.LayerInfo = Layer.Info;
			Painted.LayerData.Append(Layer.Weights.GetData(), Layer.Weights.Num());
			// A weightmap for a layer the Landscape does not list as a target is dropped on import.
			Landscape->AddTargetLayer(Layer.Name, FLandscapeTargetLayerSettings(Layer.Info), false);
		}
		Landscape->Import(FGuid::NewGuid(), 0, 0, Vertices - 1, Vertices - 1, Surface.SectionsPerComponent, Surface.SectionQuads, HeightsPerLayer, nullptr,
			WeightsPerLayer, ELandscapeImportAlphamapType::Additive, TArrayView<const FLandscapeLayer>());

		ULandscapeInfo* Info = Landscape->GetLandscapeInfo();
		check(Info);
		Info->UpdateLayerInfoMap(Landscape);
		Landscape->RegisterAllComponents();
		return Landscape;
	}

	/** The surround's material: its own colour map across it, and nothing finer. It is only ever seen from far away. */
	UMaterial* MakeSurroundMaterial(UTexture2D* Colour, int32 Quads, float AlbedoScale, TArray<UPackage*>& Packages, bool bGeometry = false)
	{
		UMaterial* Material = NewAsset<UMaterial>(bGeometry ? TEXT("M_Context") : TEXT("M_Surround"), Packages);
		UMaterialExpressionMultiply* Albedo = Node<UMaterialExpressionMultiply>(Material, -300, 0);
		Albedo->ConstB = AlbedoScale;
		if (bGeometry)
		{
			auto* Image = Node<UMaterialExpressionTextureSample>(Material, -600, 0);
			Image->Texture = Colour;
			Image->SamplerType = SAMPLERTYPE_Color;
			Image->SamplerSource = SSM_Clamp_WorldGroupSettings;
			auto* Face = Node<UMaterialExpressionVertexColor>(Material, -600, 150);
			Albedo->A.Connect(0, Image);
			// A roof or crown has a measured median. A bright boundary pixel in the aerial image
			// should tint the object, not replace its finish with the pavement next to it.
			auto* Share = Node<UMaterialExpressionMultiply>(Material, -400, 150);
			Share->A.Connect(4, Face);
			Share->ConstB = 0.2f;
			auto* Surface = Node<UMaterialExpressionLinearInterpolate>(Material, -200, 50);
			Surface->A.Connect(0, Face);
			Surface->B.Connect(0, Albedo);
			Surface->Alpha.Connect(0, Share);
			UMaterialEditingLibrary::ConnectMaterialProperty(Surface, TEXT(""), MP_BaseColor);
		}
		else
		{
			Albedo->A.Connect(0, Sample(Material, Colour, Quads, SAMPLERTYPE_Color, 0));
			UMaterialEditingLibrary::ConnectMaterialProperty(Albedo, TEXT(""), MP_BaseColor);
		}
		UMaterialExpressionConstant* Roughness = Node<UMaterialExpressionConstant>(Material, -300, 200);
		Roughness->R = 0.9f;
		UMaterialEditingLibrary::ConnectMaterialProperty(Roughness, TEXT(""), MP_Roughness);
		UMaterialEditingLibrary::RecompileMaterial(Material);
		return Material;
	}

	/**
	 * Flat ground from under the outermost surface to the horizon, in that surface's average colour. Without it
	 * the sky's empty lower half shows as a blue band past the surface's edge from any height. It only closes the band
	 * without distance fog, which would turn everything past a couple of kilometres, the plane included, dark.
	 */
	void AddHorizon(UWorld* World, const FSurface& Outer, const TArray64<uint8>& HeightBytes, const TArray64<uint8>& ColourBytes, float AlbedoScale, TArray<UPackage*>& Packages)
	{
		const uint16* Heights = reinterpret_cast<const uint16*>(HeightBytes.GetData());
		uint16 Lowest = MAX_uint16;
		for (int64 Index = 0; Index < HeightBytes.Num() / 2; ++Index)
		{
			Lowest = FMath::Min(Lowest, Heights[Index]);
		}
		FVector Sum = FVector::ZeroVector;
		const int64 Pixels = ColourBytes.Num() / 4;
		for (int64 Pixel = 0; Pixel < Pixels; ++Pixel)
		{
			Sum += FVector(FLinearColor(FColor(ColourBytes[Pixel * 4 + 2], ColourBytes[Pixel * 4 + 1], ColourBytes[Pixel * 4])));
		}
		UMaterial* Material = NewAsset<UMaterial>(TEXT("M_Horizon"), Packages);
		UMaterialExpressionConstant3Vector* Colour = Node<UMaterialExpressionConstant3Vector>(Material, -300, 0);
		Colour->Constant = FLinearColor(Sum / Pixels * AlbedoScale);
		UMaterialEditingLibrary::ConnectMaterialProperty(Colour, TEXT(""), MP_BaseColor);
		UMaterialExpressionConstant* Roughness = Node<UMaterialExpressionConstant>(Material, -300, 200);
		Roughness->R = 0.9f;
		UMaterialEditingLibrary::ConnectMaterialProperty(Roughness, TEXT(""), MP_Roughness);
		UMaterialEditingLibrary::RecompileMaterial(Material);

		const double Z = Outer.LocationCm.Z + (double(Lowest) - 32768.0) * Outer.Scale.Z / 128.0 - HorizonSinkCm;
		AStaticMeshActor* Horizon = World->SpawnActor<AStaticMeshActor>(FVector(0, 0, Z), FRotator::ZeroRotator);
		Horizon->SetActorLabel(TEXT("EnvGenHorizon"));
		UStaticMeshComponent* Mesh = Horizon->GetStaticMeshComponent();
		// The engine's plane is 100 cm on a side.
		Mesh->SetStaticMesh(LoadObject<UStaticMesh>(nullptr, TEXT("/Engine/BasicShapes/Plane.Plane")));
		Mesh->SetMaterial(0, Material);
		Mesh->SetWorldScale3D(FVector(HorizonSizeCm / 100, HorizonSizeCm / 100, 1));
		// It is only there to be seen: nothing stands on it, and it takes no part in shadows or bounce light.
		Mesh->SetCollisionEnabled(ECollisionEnabled::NoCollision);
		Mesh->SetCastShadow(false);
		Mesh->bAffectDynamicIndirectLighting = false;
		Mesh->bAffectDistanceFieldLighting = false;
	}

	/** The inventory the pipeline wrote: a table with named columns. */
	bool LoadTrees(const FString& Path, TArray<FTree>& Out, FString& Error)
	{
		FString Text;
		TSharedPtr<FJsonObject> Root;
		const TArray<TSharedPtr<FJsonValue>>* Columns = nullptr;
		const TArray<TSharedPtr<FJsonValue>>* Rows = nullptr;
		if (!FFileHelper::LoadFileToString(Text, *Path) || !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root ||
			!Root->TryGetArrayField(TEXT("columns"), Columns) || !Root->TryGetArrayField(TEXT("trees"), Rows))
		{
			Error = FString::Printf(TEXT("cannot read the tree inventory %s"), *Path);
			return false;
		}
		TMap<FString, int32> Column;
		for (int32 Index = 0; Index < Columns->Num(); ++Index)
		{
			Column.Add((*Columns)[Index]->AsString(), Index);
		}
		for (const TCHAR* Needed : {TEXT("east_m"), TEXT("north_m"), TEXT("height_m"), TEXT("crown_radius_m"), TEXT("kind"), TEXT("trunk_diameter_m"), TEXT("crown_ratio"), TEXT("yaw_deg")})
		{
			if (!Column.Contains(Needed))
			{
				Error = FString::Printf(TEXT("the tree inventory has no column '%s'"), Needed);
				return false;
			}
		}
		for (const TSharedPtr<FJsonValue>& Value : *Rows)
		{
			const TArray<TSharedPtr<FJsonValue>>& Row = Value->AsArray();
			// A missing number (no species, so no trunk) reads as zero.
			const auto Number = [&](const TCHAR* Name) { double Read = 0; Row[Column[Name]]->TryGetNumber(Read); return Read; };
			FTree& Tree = Out.AddDefaulted_GetRef();
			Tree.EastM = Number(TEXT("east_m"));
			Tree.NorthM = Number(TEXT("north_m"));
			Tree.HeightM = Number(TEXT("height_m"));
			Tree.CrownRadiusM = Number(TEXT("crown_radius_m"));
			if (Column.Contains(TEXT("visual_crown_scale"))) Tree.VisualCrownScale = FMath::Clamp(Number(TEXT("visual_crown_scale")), 0.7, 1.0);
			Tree.TrunkDiameterM = Number(TEXT("trunk_diameter_m"));
			Tree.CrownRatio = Number(TEXT("crown_ratio"));
			Tree.YawDeg = Number(TEXT("yaw_deg"));
			Tree.Kind = FName(*Row[Column[TEXT("kind")]]->AsString());
		}
		return true;
	}

	/** The meshes materials.json names for each kind of tree. They ship with an engine plugin; nothing is imported. */
	bool LoadTreeMeshes(const FString& Directory, TArray<FTreeMesh>& Out, FString& Error)
	{
		FString Text;
		TSharedPtr<FJsonObject> Root;
		const TSharedPtr<FJsonObject>* Trees = nullptr;
		const TSharedPtr<FJsonObject>* Kinds = nullptr;
		if (!FFileHelper::LoadFileToString(Text, *(Directory / TEXT("materials.json"))) || !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root ||
			!Root->TryGetObjectField(TEXT("trees"), Trees) || !(*Trees)->TryGetObjectField(TEXT("kinds"), Kinds))
		{
			Error = TEXT("materials.json has no trees.kinds; run fetch-materials.ps1 again");
			return false;
		}
		for (const auto& Kind : (*Kinds)->Values)
		{
			for (const TSharedPtr<FJsonValue>& Path : Kind.Value->AsArray())
			{
				FTreeMesh& Mesh = Out.AddDefaulted_GetRef();
				Mesh.Kind = FName(*Kind.Key);
				Mesh.Asset = LoadObject<USkinnedAsset>(nullptr, *Path->AsString());
				if (!Mesh.Asset)
				{
					Error = FString::Printf(TEXT("cannot load the tree mesh %s; is the plugin it ships in enabled?"), *Path->AsString());
					return false;
				}
				const FBoxSphereBounds Bounds = Mesh.Asset->GetBounds();
				Mesh.HeightCm = 2 * Bounds.BoxExtent.Z;
				Mesh.RadiusCm = (Bounds.BoxExtent.X + Bounds.BoxExtent.Y) / 2;
				if (Mesh.HeightCm <= 0 || Mesh.RadiusCm <= 0)
				{
					Error = FString::Printf(TEXT("tree mesh %s has empty bounds"), *Path->AsString());
					return false;
				}
			}
		}
		return true;
	}

	/** The height of the imported surface at a point, in world centimetres, between its four vertices. */
	double SurfaceZ(const FSurface& Surface, const TArray64<uint8>& HeightBytes, double NorthCm, double EastCm)
	{
		const uint16* Heights = reinterpret_cast<const uint16*>(HeightBytes.GetData());
		const int32 Last = Surface.Vertices - 1;
		const double North = FMath::Clamp((NorthCm - Surface.LocationCm.X) / Surface.Scale.X, 0.0, double(Last));
		const double East = FMath::Clamp((EastCm - Surface.LocationCm.Y) / Surface.Scale.Y, 0.0, double(Last));
		const int32 N0 = FMath::Min(int32(North), Last - 1), E0 = FMath::Min(int32(East), Last - 1);
		const auto At = [&](int32 E, int32 N) { return double(Heights[E * Surface.Vertices + N]); };
		const double Low = FMath::Lerp(At(E0, N0), At(E0, N0 + 1), North - N0);
		const double High = FMath::Lerp(At(E0 + 1, N0), At(E0 + 1, N0 + 1), North - N0);
		return Surface.LocationCm.Z + (FMath::Lerp(Low, High, East - E0) - 32768.0) * Surface.Scale.Z / 128.0;
	}

	/**
	 * Stand every tree of the inventory on the surface, at its measured height and crown width. Each takes the mesh
	 * of its kind selected among similarly sized meshes. The meshes are instanced, cast shadows, and carry the tree
	 * stencil. Collision is separate and unseen: a cylinder for the trunk and one bounding the crown, sized from
	 * the species' inventory records.
	 */
	AActor* AddTrees(UWorld* World, const FManifest& Manifest, const TArray64<uint8>& HeightBytes, const TArray<FTree>& Trees, TArray<FTreeMesh>& Meshes, int32& Placed)
	{
		AActor* Actor = World->SpawnActor<AActor>();
		Actor->SetActorLabel(TEXT("EnvGenTrees"));
		Actor->Tags.Add(EnvGenStandingTag());
		USceneComponent* Root = NewObject<USceneComponent>(Actor, TEXT("Root"));
		Root->SetMobility(EComponentMobility::Static);
		Actor->SetRootComponent(Root);
		Actor->AddInstanceComponent(Root);
		Root->RegisterComponent();
		const int32 Stencil = int32(Manifest.StencilClasses->GetNumberField(TEXT("tree")));
		for (int32 Index = 0; Index < Meshes.Num(); ++Index)
		{
			FTreeMesh& Mesh = Meshes[Index];
			Mesh.Instances = NewObject<UInstancedSkinnedMeshComponent>(Actor, *FString::Printf(TEXT("Trees_%s_%d"), *Mesh.Kind.ToString(), Index));
			Mesh.Instances->SetupAttachment(Root);
			Mesh.Instances->SetSkinnedAsset(Mesh.Asset);
			Mesh.Instances->SetMobility(EComponentMobility::Static);
			Mesh.Instances->PrimaryComponentTick.bCanEverTick = false;
			// Provider-free assemblies keep their reference pose at every distance.
			Mesh.Instances->SetAnimationMinScreenSize(1e10f);
			Mesh.Instances->SetCollisionEnabled(ECollisionEnabled::NoCollision);
			Mesh.Instances->SetRenderCustomDepth(true);
			Mesh.Instances->SetCustomDepthStencilValue(Stencil);
			Actor->AddInstanceComponent(Mesh.Instances);
			Mesh.Instances->RegisterComponent();
		}
		// The engine's cylinder is 100 cm across and 100 cm tall, centred on its origin.
		UInstancedStaticMeshComponent* Solid = NewObject<UInstancedStaticMeshComponent>(Actor, TEXT("TreeCollision"));
		Solid->SetupAttachment(Root);
		Solid->SetStaticMesh(LoadObject<UStaticMesh>(nullptr, TEXT("/Engine/BasicShapes/Cylinder.Cylinder")));
		Solid->SetMobility(EComponentMobility::Static);
		Solid->SetCollisionProfileName(TEXT("BlockAll"));
		Solid->SetVisibility(false);
		Solid->SetHiddenInGame(true);
		Solid->SetCastShadow(false);
		Actor->AddInstanceComponent(Solid);
		Solid->RegisterComponent();

		Placed = 0;
		for (const FTree& Tree : Trees)
		{
			double BestStretch = TNumericLimits<double>::Max();
			for (FTreeMesh& Mesh : Meshes)
			{
				if (Mesh.Kind == Tree.Kind)
				{
					BestStretch = FMath::Min(BestStretch, FMath::Abs(FMath::Loge(Tree.HeightM * 100 / Mesh.HeightCm)));
				}
			}
			TArray<FTreeMesh*> Candidates;
			for (FTreeMesh& Mesh : Meshes)
			{
				if (Mesh.Kind == Tree.Kind && FMath::Abs(FMath::Loge(Tree.HeightM * 100 / Mesh.HeightCm)) <= BestStretch + FMath::Loge(1.25))
				{
					Candidates.Add(&Mesh);
				}
			}
			if (Candidates.IsEmpty())
			{
				continue;
			}
			FRandomStream Choice(FMath::FloorToInt(Tree.YawDeg * 1000000));
			FTreeMesh* Best = Candidates[Choice.RandRange(0, Candidates.Num() - 1)];
			const FVector Foot(Tree.NorthM * 100, Tree.EastM * 100, SurfaceZ(Manifest.Tile, HeightBytes, Tree.NorthM * 100, Tree.EastM * 100));
			const double Wide = Tree.CrownRadiusM * 100 / Best->RadiusCm, Tall = Tree.HeightM * 100 / Best->HeightCm;
			const FBoxSphereBounds Bounds = Best->Asset->GetBounds();
			const FVector Origin = Foot - FVector(0, 0, (Bounds.Origin.Z - Bounds.BoxExtent.Z) * Tall);
			// Opposing axis changes preserve the measured crown's area, with modest silhouette variation.
			const double Aspect = Choice.FRandRange(0.9f, 1.1f);
			Best->Instances->AddInstance(FTransform(FRotator(0, Tree.YawDeg, 0), Origin, FVector(Wide * Aspect * Tree.VisualCrownScale, Wide / Aspect * Tree.VisualCrownScale, Tall)), 0, true);
			++Placed;
			if (Tree.TrunkDiameterM > 0 && Tree.CrownRatio > 0)
			{
				const double HeightCm = Tree.HeightM * 100, CrownCm = HeightCm * Tree.CrownRatio;
				Solid->AddInstance(FTransform(FRotator::ZeroRotator, Foot + FVector(0, 0, (HeightCm - CrownCm) / 2), FVector(Tree.TrunkDiameterM, Tree.TrunkDiameterM, (HeightCm - CrownCm) / 100)), true);
				Solid->AddInstance(FTransform(FRotator::ZeroRotator, Foot + FVector(0, 0, HeightCm - CrownCm / 2), FVector(Tree.CrownRadiusM * 2, Tree.CrownRadiusM * 2, CrownCm / 100)), true);
			}
		}
		return Actor;
	}

	/**
	 * Trace down onto trees spread through the inventory, against their collision alone. Returns how far the worst
	 * hit is from the tree's measured top, and counts the trees a trace passed through.
	 */
	double WorstTreeTopErrorCm(AActor* Trees, const FManifest& Manifest, const TArray64<uint8>& HeightBytes, const TArray<FTree>& Inventory, int32& Checked, int32& Missed)
	{
		UInstancedStaticMeshComponent* Solid = Trees->FindComponentByClass<UInstancedStaticMeshComponent>();
		double Worst = 0;
		Checked = Missed = 0;
		const int32 Step = FMath::Max(Inventory.Num() / TreeChecks, 1);
		for (int32 Index = 0; Index < Inventory.Num(); Index += Step)
		{
			const FTree& Tree = Inventory[Index];
			if (Tree.TrunkDiameterM <= 0 || Tree.CrownRatio <= 0)
			{
				continue;
			}
			++Checked;
			const FVector Foot(Tree.NorthM * 100, Tree.EastM * 100, SurfaceZ(Manifest.Tile, HeightBytes, Tree.NorthM * 100, Tree.EastM * 100));
			FHitResult Hit;
			// A taller neighbour's crown may reach over this tree's top, so the hit may be higher, never lower.
			if (!Solid || !Solid->LineTraceComponent(Hit, Foot + FVector(0, 0, 200000), Foot, FCollisionQueryParams()))
			{
				++Missed;
				continue;
			}
			Worst = FMath::Max(Worst, Foot.Z + Tree.HeightM * 100 - Hit.Location.Z);
		}
		return Worst;
	}

	/** The building inventory the pipeline wrote. */
	bool LoadBuildings(const FString& Path, TArray<FBuilding>& Out, FString& Error)
	{
		FString Text;
		TSharedPtr<FJsonObject> Root;
		const TArray<TSharedPtr<FJsonValue>>* Rows = nullptr;
		if (!FFileHelper::LoadFileToString(Text, *Path) || !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root || !Root->TryGetArrayField(TEXT("buildings"), Rows))
		{
			Error = FString::Printf(TEXT("cannot read the building inventory %s"), *Path);
			return false;
		}
		for (const TSharedPtr<FJsonValue>& Value : *Rows)
		{
			const TSharedPtr<FJsonObject> Item = Value->AsObject();
			FBuilding& Building = Out.AddDefaulted_GetRef();
			Building.EastM = Item->GetNumberField(TEXT("east_m"));
			Building.NorthM = Item->GetNumberField(TEXT("north_m"));
			Building.HeightM = Item->GetNumberField(TEXT("height_m"));
			Building.Architecture.Read(Item);
			Building.RoofCheckPoint = Building.Architecture.RoofCheckPoint(FVector2D(Building.EastM, Building.NorthM));
			const TArray<TSharedPtr<FJsonValue>>& Albedo = Item->GetArrayField(TEXT("roof_albedo"));
			Building.RoofAlbedo = FLinearColor(float(Albedo[0]->AsNumber()), float(Albedo[1]->AsNumber()), float(Albedo[2]->AsNumber()));
			for (const TSharedPtr<FJsonValue>& RingValue : Item->GetArrayField(TEXT("rings")))
			{
				TArray<FVector2D>& Ring = Building.Rings.AddDefaulted_GetRef();
				for (const TSharedPtr<FJsonValue>& Point : RingValue->AsArray())
				{
					Ring.Add(FVector2D(Point->AsArray()[0]->AsNumber(), Point->AsArray()[1]->AsNumber()));
				}
			}
			for (const TSharedPtr<FJsonValue>& Triangle : Item->GetArrayField(TEXT("roof_triangles")))
			{
				const TArray<TSharedPtr<FJsonValue>>& Corners = Triangle->AsArray();
				Building.RoofTriangles.Add(FIntVector(int32(Corners[0]->AsNumber()), int32(Corners[1]->AsNumber()), int32(Corners[2]->AsNumber())));
			}
		}
		return true;
	}

	UMaterial* MakeBuildingMaterial(float Roughness, TArray<UPackage*>& Packages)
	{
		return EnvGenArchitecture::MakeMaterial(GeneratedPath, Roughness, Packages);
	}

	/**
	 * Stand measured footprints on the surface and add the inventory's architectural kit.
	 * Geometry is merged per tile square for rendering and collision.
	 */
	TArray<AActor*> AddBuildings(UWorld* World, const FManifest& Manifest, const TArray64<uint8>& HeightBytes, TArray<FBuilding>& Buildings, UMaterial* Material, TArray<UPackage*>& Packages, int32& Placed)
	{
		constexpr double SquareM = 126;
		constexpr double SinkCm = 30;
		TMap<FIntPoint, TArray<int32>> Squares;
		for (int32 Index = 0; Index < Buildings.Num(); ++Index)
		{
			Squares.FindOrAdd(FIntPoint(FMath::FloorToInt(Buildings[Index].EastM / SquareM), FMath::FloorToInt(Buildings[Index].NorthM / SquareM))).Add(Index);
		}
		const int32 Stencil = int32(Manifest.StencilClasses->GetNumberField(TEXT("building")));
		const FLinearColor Wall(Manifest.WallAlbedo, Manifest.WallAlbedo, Manifest.WallAlbedo, EnvGenArchitecture::Plain);
		TArray<AActor*> Actors;
		Placed = 0;
		for (const TPair<FIntPoint, TArray<int32>>& Square : Squares)
		{
			UStaticMesh* Mesh = NewAsset<UStaticMesh>(FString::Printf(TEXT("SM_Buildings_%d_%d"), Square.Key.X, Square.Key.Y), Packages);
			FMeshDescription Description;
			FMeshDescription CollisionDescription;
			FStaticMeshAttributes(CollisionDescription).Register();
			FStaticMeshAttributes(CollisionDescription).GetVertexInstanceUVs().SetNumChannels(1);
			CollisionDescription.CreatePolygonGroup();
			bool bStructural = true;
			FVector TextureOrigin = FVector::ZeroVector, RoofU = FVector::ForwardVector, RoofV = FVector::RightVector;
			FStaticMeshAttributes Attributes(Description);
			Attributes.Register();
			TVertexAttributesRef<FVector3f> Positions = Attributes.GetVertexPositions();
			TVertexInstanceAttributesRef<FVector3f> Normals = Attributes.GetVertexInstanceNormals();
			TVertexInstanceAttributesRef<FVector2f> Uvs = Attributes.GetVertexInstanceUVs();
			Uvs.SetNumChannels(4);
			TPolygonGroupAttributesRef<FName> Slots = Attributes.GetPolygonGroupMaterialSlotNames();
			const FPolygonGroupID Group = Description.CreatePolygonGroup();
			Slots[Group] = FName(TEXT("Building"));
			// A mesh description's polygon faces the side its corners run counter-clockwise on, which here is the side
			// opposite (B - A) x (C - A) (the build's collision trace proves it). A triangle is turned to face its normal.
			const auto AddTriangle = [&](FVector A, FVector B, FVector C, const FVector& Normal, const FLinearColor& Colour)
			{
				if (FVector::CrossProduct(B - A, C - A).Dot(Normal) > 0)
				{
					Swap(B, C);
				}
				FVertexInstanceID Corners[3];
				const FVector* Points[3] = {&A, &B, &C};
				for (int32 Corner = 0; Corner < 3; ++Corner)
				{
					const FVertexID Vertex = Description.CreateVertex();
					Positions[Vertex] = FVector3f(*Points[Corner]);
					Corners[Corner] = Description.CreateVertexInstance(Vertex);
					Normals[Corners[Corner]] = FVector3f(Normal);
					Uvs.Set(Corners[Corner], 2, FVector2f(Colour.R, Colour.G));
					Uvs.Set(Corners[Corner], 3, FVector2f(Colour.B, Colour.A));
					const FVector P = (*Points[Corner]-TextureOrigin) * 0.01;
					const FVector Tangent = FVector::CrossProduct(FVector::UpVector, Normal).GetSafeNormal();
					Uvs.Set(Corners[Corner], 0, FMath::Abs(Normal.Z) > 0.5 ? FVector2f(P.Dot(RoofU), P.Dot(RoofV)) : FVector2f(P.Dot(Tangent), P.Z));
				}
				Description.CreatePolygon(Group, {Corners[0], Corners[1], Corners[2]});
				if (bStructural) { EnvGenArchitecture::AppendCollisionTriangle(CollisionDescription, A, B, C, Normal); }
			};
			for (const int32 Index : Square.Value)
			{
				FBuilding& Building = Buildings[Index];
				const FLinearColor Facade = Building.Architecture.bDetailed ? Building.Architecture.Wall : Wall;
				const double AnchorZ = SurfaceZ(Manifest.Tile, HeightBytes, Building.NorthM * 100, Building.EastM * 100);
				bStructural = true;
				TextureOrigin = FVector(Building.NorthM*100, Building.EastM*100, AnchorZ);
				RoofU = FVector(Building.Architecture.Along.Y, Building.Architecture.Along.X, 0);
				RoofV = FVector(Building.Architecture.Along.X, -Building.Architecture.Along.Y, 0);
				TArray<double> Ground;
				double RequiredRoofZ = AnchorZ;
				for (const TArray<FVector2D>& Ring : Building.Rings)
				{
					for (const FVector2D& Point : Ring)
					{
						Ground.Add(SurfaceZ(Manifest.Tile, HeightBytes, Point.Y * 100, Point.X * 100));
						const double Clearance = Building.Architecture.StandRows > 0 ? 0 : 50;
						RequiredRoofZ = FMath::Max(RequiredRoofZ, Ground.Last()+Clearance-Building.Architecture.RoofOffsetM(Point)*100);
					}
				}
				// On a slope the roof is a roof height over the anchor, but never under the ground at a corner.
				Building.TopCm = FMath::Max(AnchorZ + Building.HeightM * 100, RequiredRoofZ);
				Building.TerrainLiftCm = Building.TopCm-(AnchorZ + Building.HeightM * 100);
				int32 First = 0;
				const auto Corner = [&](const FVector2D& Point, double Z) { return FVector(Point.Y * 100, Point.X * 100, Z); };
				for (const TArray<FVector2D>& Ring : Building.Rings)
				{
					for (int32 Point = 0; Point < Ring.Num(); ++Point)
					{
						const FVector2D& From = Ring[Point];
						const FVector2D& To = Ring[(Point + 1) % Ring.Num()];
						Building.Architecture.AddWall(From, To, Ground[First+Point]-SinkCm, Ground[First+(Point+1)%Ring.Num()]-SinkCm, Building.TopCm, Facade, AddTriangle);
					}
					First += Ring.Num();
				}
				TArray<FVector2D> Points;
				for (const TArray<FVector2D>& Ring : Building.Rings)
				{
					Points.Append(Ring);
				}
				const FLinearColor Roof = Building.Architecture.RoofColour(Building.RoofAlbedo);
				if (!Building.Architecture.AddRoof(Building.TopCm, Roof, AddTriangle))
				{
					for (const FIntVector& Triangle : Building.RoofTriangles)
					{
						AddTriangle(Corner(Points[Triangle.X], Building.TopCm), Corner(Points[Triangle.Y], Building.TopCm), Corner(Points[Triangle.Z], Building.TopCm), FVector::UpVector, Roof);
					}
				}
				bStructural = false;
				Building.Architecture.AddDetails(Building.Rings, Building.TopCm, Building.RoofCheckPoint,
					[&](double East, double North) { return SurfaceZ(Manifest.Tile, HeightBytes, North*100, East*100); }, AddTriangle);
				Building.TopCm += Building.Architecture.RoofOffsetM(Building.RoofCheckPoint)*100;
				++Placed;
			}
			Mesh->GetStaticMaterials().Add(FStaticMaterial(Material, FName(TEXT("Building"))));
			UStaticMesh::FBuildMeshDescriptionsParams Params;
			Params.bBuildSimpleCollision = false;
			Params.bFastBuild = false;
			Params.PerLODOverrides.AddDefaulted_GetRef().bUseFullPrecisionUVs = true;
			Mesh->GetNaniteSettings().bEnabled = true;
			Mesh->GetNaniteSettings().FallbackPercentTriangles = 1.0f;
			Mesh->GetNaniteSettings().FallbackRelativeError = 0.0f;
			Mesh->BuildFromMeshDescriptions({&Description}, Params);
			FStaticMeshCompilingManager::Get().FinishCompilation({Mesh});
			AStaticMeshActor* Actor = World->SpawnActor<AStaticMeshActor>(FVector::ZeroVector, FRotator::ZeroRotator);
			Actor->SetActorLabel(FString::Printf(TEXT("EnvGenBuildings_%d_%d"), Square.Key.X, Square.Key.Y));
			Actor->Tags.Add(EnvGenStandingTag());
			UStaticMeshComponent* Component = Actor->GetStaticMeshComponent();
			Component->SetMobility(EComponentMobility::Static);
			Component->SetStaticMesh(Mesh);
			Component->SetCollisionProfileName(TEXT("NoCollision"));
			// Screen-space contact rays self-occlude the thin seating rows; normal mesh shadows remain enabled.
			Component->SetCastContactShadow(false);
			Component->SetRenderCustomDepth(true);
			Component->SetCustomDepthStencilValue(Stencil);
			EnvGenArchitecture::AttachCollision(Actor, CollisionDescription, GeneratedPath, FString::Printf(TEXT("SM_BuildingCollision_%d_%d"), Square.Key.X, Square.Key.Y), Packages);
			Actors.Add(Actor);
		}
		return Actors;
	}

	/**
	 * Trace down onto buildings spread through the inventory, and return how far the worst hit is from the roof the
	 * build placed, counting the traces that found no building. Trees are ignored: a crown may overhang a roof.
	 */
	double WorstBuildingTopErrorCm(UWorld* World, const FManifest& Manifest, const TArray<FBuilding>& Inventory, const AActor* Trees, const TArray<AActor*>& Streetscape, int32& Checked, int32& Missed)
	{
		double Worst = 0;
		Checked = Missed = 0;
		FCollisionQueryParams Params;
		Params.AddIgnoredActors(Streetscape);
		if (Trees)
		{
			Params.AddIgnoredActor(Trees);
		}
		for (int32 Index = 0; Index < Inventory.Num(); ++Index)
		{
			const FBuilding& Building = Inventory[Index];
			++Checked;
			const FVector At(Building.RoofCheckPoint.Y * 100, Building.RoofCheckPoint.X * 100, 0);
			FHitResult Hit;
			if (!World->LineTraceSingleByChannel(Hit, At + FVector(0, 0, 200000), At - FVector(0, 0, 200000), ECC_WorldStatic, Params) || !Hit.GetActor() || !Hit.GetActor()->ActorHasTag(EnvGenStandingTag()))
			{
				++Missed;
				continue;
			}
			const double Error = FMath::Abs(Hit.Location.Z - Building.TopCm);
			if (Error > SurfaceToleranceCm) { UE_LOG(LogEnvGen, Warning, TEXT("building %d roof collision error %.3f cm"), Index, Error); }
			Worst = FMath::Max(Worst, Error);
		}
		return Worst;
	}

	void AddSiteInfo(UWorld* World, const FManifest& Manifest)
	{
		AEnvGenSiteInfo* Site = World->SpawnActor<AEnvGenSiteInfo>();
		Site->SetActorLabel(TEXT("EnvGenSiteInfo"));
		const FJsonObject& Geo = *Manifest.Georeference;
		Site->ProjectedCrs = Geo.GetStringField(TEXT("crs"));
		Site->OriginEastingM = Geo.GetNumberField(TEXT("origin_easting_m"));
		Site->OriginNorthingM = Geo.GetNumberField(TEXT("origin_northing_m"));
		Site->OriginLatitudeDeg = Geo.GetNumberField(TEXT("origin_latitude_deg"));
		Site->OriginLongitudeDeg = Geo.GetNumberField(TEXT("origin_longitude_deg"));
		Site->OriginHeightM = Geo.GetNumberField(TEXT("origin_height_m"));
		Site->VerticalDatum = Geo.GetStringField(TEXT("vertical_datum"));
		Site->TrueNorthFromGridNorthDeg = Geo.GetNumberField(TEXT("true_north_from_grid_north_deg"));
		Site->GridToWorldYawDeg = Manifest.GridToWorldYawDeg;
		Site->TileSizeCm = Manifest.TileSizeCm;
		for (const auto& Class : Manifest.StencilClasses->Values)
		{
			Site->StencilClasses.Add(FName(*Class.Key), int32(Class.Value->AsNumber()));
		}
	}

	/**
	 * Trace the collision surface at vertices spread unevenly over the tile and compare with the heights
	 * that were imported. A transposed or mirrored import fails this; so does missing collision.
	 */
	double WorstSurfaceErrorCm(UWorld* World, const FManifest& Manifest, const TArray64<uint8>& HeightBytes, const TArray<const AActor*>& Above, int32& Missed, const FQuat& GridToWorld = FQuat::Identity)
	{
		const uint16* Heights = reinterpret_cast<const uint16*>(HeightBytes.GetData());
		const int32 Last = Manifest.Tile.Vertices - 1;
		double Worst = 0;
		Missed = 0;
		// What stands on the ground is not the ground.
		FCollisionQueryParams Params;
		for (const AActor* Standing : Above)
		{
			if (Standing)
			{
				Params.AddIgnoredActor(Standing);
			}
		}
		for (const double* Fraction : CheckPoints)
		{
			const int32 NorthIndex = FMath::RoundToInt32(Fraction[0] * Last);
			const int32 EastIndex = FMath::RoundToInt32(Fraction[1] * Last);
			const double Expected = Manifest.Tile.LocationCm.Z + (double(Heights[EastIndex * Manifest.Tile.Vertices + NorthIndex]) - 32768.0) * Manifest.Tile.Scale.Z / 128.0;
			const FVector At = GridToWorld.RotateVector(FVector(Manifest.Tile.LocationCm.X + NorthIndex * Manifest.Tile.Scale.X,
				Manifest.Tile.LocationCm.Y + EastIndex * Manifest.Tile.Scale.Y, 0));
			FHitResult Hit;
			if (!World->LineTraceSingleByChannel(Hit, At + FVector(0, 0, 200000), At - FVector(0, 0, 200000), ECC_WorldStatic, Params))
			{
				++Missed;
				continue;
			}
			Worst = FMath::Max(Worst, FMath::Abs(Hit.Location.Z - Expected));
		}
		return Worst;
	}

	/**
	 * Read every layer's merged weight back at the manifest's check points and compare it with what the manifest
	 * says is there. Returns the largest difference out of 255, or 255 if a layer cannot be read. A dropped,
	 * swapped or transposed weightmap fails this; so does a layer attached to the wrong file.
	 */
	int32 WorstWeightError(ALandscape* Landscape, const FManifest& Manifest)
	{
		ULandscapeInfo* Info = Landscape->GetLandscapeInfo();
		int32 Worst = 0;
		FLandscapeEditDataInterface Edit(Info);
		for (const FCheckPoint& Point : Manifest.CheckPoints)
		{
			const int32 Last = Manifest.Tile.Vertices - 1;
			if (Last < 1 || Point.North < 0 || Point.East < 0 || Point.North > Last || Point.East > Last) return 255;
			for (const FLayer& Layer : Manifest.Layers)
			{
				ULandscapeLayerInfoObject* Merged = Info->GetLayerInfoByName(Layer.Name);
				const int32* Expected = Point.Weights.Find(Layer.Name);
				if (!Merged || !Expected)
				{
					return 255;
				}
				// At the positive landscape edge a singleton query selects the next (absent) component.
				const int32 X1 = FMath::Min(Point.North, Last - 1), Y1 = FMath::Min(Point.East, Last - 1);
				uint8 Weights[4] = {};
				Edit.GetWeightDataFast(Merged, X1, Y1, Point.North, Point.East, Weights, 2);
				const uint8 Weight = Weights[(Point.East - Y1) * 2 + Point.North - X1];
				Worst = FMath::Max(Worst, FMath::Abs(int32(Weight) - *Expected));
			}
		}
		return Worst;
	}
}

struct FEnvGenLevelBuild::FState
{
	FManifest Manifest;
	FString MapPath;
	TArray64<uint8> HeightBytes;
	TArray<UPackage*> Packages;
	UWorld* World = nullptr;
	ALandscape* Landscape = nullptr;
	ALandscape* Surround = nullptr;
	FEnvGenContextState ContextGeometry;
	TArray<FTree> Trees;
	AActor* TreeActor = nullptr;
	int32 TreesPlaced = 0;
	TArray<FBuilding> Buildings;
	TArray<AActor*> BuildingActors;
	int32 BuildingsPlaced = 0;
	int32 MaterialErrors = 0;
	TArray<AActor*> StreetscapeActors;
	TSharedRef<FJsonObject> StreetscapeReceipt = MakeShared<FJsonObject>();
	float Waited = 0;
	int32 Frames = 0;
};

bool FEnvGenLevelBuild::Start(const FString& ManifestPath, const FString& MapPath, const FString& MaterialsDirectory)
{
	State = MakeShared<FState>();
	State->MapPath = MapPath.IsEmpty() ? FString(DefaultMapPath) : MapPath;
	// The target map is deleted and rewritten, so it may only be one of ours.
	if (!State->MapPath.StartsWith(OwnedPath))
	{
		UE_LOG(LogEnvGen, Error, TEXT("the map must be under %s, got %s"), OwnedPath, *State->MapPath);
		return false;
	}
	UClass* GameMode = AEnvGenGameMode::StaticClass();
	FString GameModePath;
	if (FParse::Value(FCommandLine::Get(), TEXT("EnvGenGameMode="), GameModePath))
	{
		GameMode = LoadClass<AGameModeBase>(nullptr, *GameModePath);
		if (!GameMode)
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot load level GameMode %s"), *GameModePath);
			return false;
		}
	}
	FManifest& Manifest = State->Manifest;
	FString Error;
	if (!LoadManifest(ManifestPath, Manifest, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	if (FParse::Param(FCommandLine::Get(), TEXT("EnvGenTrueNorth")))
	{
		double TrueNorth;
		if (!Manifest.Georeference->TryGetNumberField(TEXT("true_north_from_grid_north_deg"), TrueNorth) || !FMath::IsFinite(TrueNorth))
		{
			UE_LOG(LogEnvGen, Error, TEXT("true-north flight requires a finite grid convergence in the manifest"));
			return false;
		}
		Manifest.GridToWorldYawDeg = -TrueNorth;
	}

	if (!LoadScans(MaterialsDirectory, Manifest.Layers, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	TArray<FTreeMesh> TreeMeshes;
	if (!Manifest.BuildingsFile.IsEmpty() && !LoadBuildings(Manifest.Directory / Manifest.BuildingsFile, State->Buildings, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	if (!Manifest.TreesFile.IsEmpty() && (!LoadTrees(Manifest.Directory / Manifest.TreesFile, State->Trees, Error) || !LoadTreeMeshes(MaterialsDirectory, TreeMeshes, Error)))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	for (FLayer& Layer : Manifest.Layers)
	{
		int32 Width = 0, Height = 0;
		if (!DecodePng(Manifest.Directory / Layer.File, ERGBFormat::Gray, 8, Layer.Weights, Width, Height) || Width != Manifest.Tile.Vertices || Height != Manifest.Tile.Vertices)
		{
			UE_LOG(LogEnvGen, Error, TEXT("%s is not a %dx%d 8-bit grey PNG"), *Layer.File, Manifest.Tile.Vertices, Manifest.Tile.Vertices);
			return false;
		}
	}
	TArray64<uint8> MacroBytes, SurroundHeightBytes, SurroundColourBytes;
	FIntPoint MacroSize(0, 0), SurroundColourSize(0, 0);
	if (!DecodeSurface(Manifest, Manifest.Tile, State->HeightBytes, MacroBytes, MacroSize))
	{
		return false;
	}
	if (Manifest.Surround && !DecodeSurface(Manifest, *Manifest.Surround, SurroundHeightBytes, SurroundColourBytes, SurroundColourSize))
	{
		return false;
	}
	TArray64<uint8> GeometryColourBytes;
	int32 GeometryWidth = 0, GeometryHeight = 0;
	if (!Manifest.GeometryColourFile.IsEmpty() && (Manifest.GeometryColourFile != TEXT("context_geometry_colour.png")
		|| !DecodePng(Manifest.Directory / Manifest.GeometryColourFile, ERGBFormat::BGRA, 8, GeometryColourBytes, GeometryWidth, GeometryHeight)
		|| GeometryWidth != SurroundColourSize.X || GeometryHeight != SurroundColourSize.Y))
	{
		UE_LOG(LogEnvGen, Error, TEXT("invalid context geometry colour image"));
		return false;
	}

	const auto StreetscapeHeight = [&](double North, double East) {
		return EnvGenStreetscapeHeight(State->HeightBytes, Manifest.Tile.Vertices,
			Manifest.Tile.LocationCm, Manifest.Tile.Scale, North, East);
	};
	TArray64<uint8> StreetscapeMaskBytes;
	int32 StreetscapeMaskWidth = 0, StreetscapeMaskHeight = 0;
	if ((!Manifest.StreetscapeMaskFile.IsEmpty() && !DecodePng(Manifest.Directory / Manifest.StreetscapeMaskFile,
		ERGBFormat::Gray, 8, StreetscapeMaskBytes, StreetscapeMaskWidth, StreetscapeMaskHeight))
		|| !ValidateEnvGenStreetscape(ManifestPath, StreetscapeHeight, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("streetscape preflight failed: %s"), Error.IsEmpty() ? TEXT("cannot decode grass mask") : *Error);
		return false;
	}

	const bool bCalibratedTurf = !Manifest.Turf.FieldGreen.IsEmpty();
	TMap<FString, TArray64<uint8>> VerifiedControlPixels;
	if (bCalibratedTurf)
	{
		for (const FString& Name : {Manifest.Turf.GrowthFile, Manifest.Turf.ConditionFile, Manifest.Turf.ColourConditionFile, Manifest.Turf.NearConditionFile})
		{
			TArray64<uint8> Compressed, Pixels;
			int32 Width = 0, Height = 0;
			if (!FFileHelper::LoadFileToArray(Compressed, *(Manifest.Directory / Name)) ||
				!FSHA1::HashBuffer(Compressed.GetData(), Compressed.Num()).ToString().Equals(Manifest.Turf.ControlSha1[Name], ESearchCase::IgnoreCase) ||
				((Name == Manifest.Turf.ColourConditionFile || Name == Manifest.Turf.NearConditionFile) &&
					(Compressed.Num() < 26 || Compressed[24] != 8 || Compressed[25] != 2)) ||
				!DecodeImageBytes(Compressed, ERGBFormat::BGRA, 8, Pixels, Width, Height, EImageFormat::PNG) ||
				Width != Manifest.Turf.ControlPixels || Height != Manifest.Turf.ControlPixels)
			{
				UE_LOG(LogEnvGen, Error, TEXT("invalid turf control %s; rebuild the pipeline"), *Name);
				return false;
			}
			if (Name == Manifest.Turf.ColourConditionFile || Name == Manifest.Turf.NearConditionFile)
			{
				for (int64 Index = 0; Index < Pixels.Num(); Index += 4)
					if (Pixels[Index] != 0)
					{
						UE_LOG(LogEnvGen, Error, TEXT("invalid turf reserved channel in %s; rebuild the pipeline"), *Name);
						return false;
					}
			}
			VerifiedControlPixels.Add(Name, MoveTemp(Pixels));
		}
	}

	// From scratch: nothing generated by an earlier run survives. The editor starts on a blank map first,
	// so the old level and its assets are not loaded when their files go.
	State->World = UEditorLoadingAndSavingUtils::NewBlankMap(false);
	if (!State->World)
	{
		UE_LOG(LogEnvGen, Error, TEXT("could not create a blank map"));
		return false;
	}
	FString GeneratedDirectory, MapFile;
	if (!FPackageName::TryConvertLongPackageNameToFilename(FString(GeneratedPath), GeneratedDirectory) ||
		!FPackageName::TryConvertLongPackageNameToFilename(State->MapPath, MapFile, FPackageName::GetMapPackageExtension()))
	{
		UE_LOG(LogEnvGen, Error, TEXT("cannot turn %s or %s into a file path"), GeneratedPath, *State->MapPath);
		return false;
	}
	const FString ReceiptPath = FPaths::ProjectSavedDir() / TEXT("EnvGen/build_receipt.json");
	if (!IFileManager::Get().Delete(*ReceiptPath, false))
	{
		UE_LOG(LogEnvGen, Error, TEXT("cannot invalidate the previous build receipt"));
		return false;
	}
	IFileManager::Get().DeleteDirectory(*GeneratedDirectory, false, true);
	IFileManager::Get().Delete(*MapFile);

	UTexture2D* Macro = MakeTexture(TEXT("T_MacroColour"), MacroSize.X, MacroSize.Y, TSF_BGRA8, MacroBytes.GetData(), true, State->Packages);
	UTexture2D* StreetscapeMask = nullptr;
	if (!Manifest.StreetscapeMaskFile.IsEmpty())
	{
		StreetscapeMask = MakeTexture(TEXT("T_StreetscapeGrass"), StreetscapeMaskWidth, StreetscapeMaskHeight,
			TSF_G8, StreetscapeMaskBytes.GetData(), false, State->Packages, TC_Grayscale);
		// A streamed coarse mip can put every blade of an edge tuft on the wrong side.
		StreetscapeMask->NeverStream = true;
		StreetscapeMask->MipGenSettings = TMGS_NoMipmaps;
		StreetscapeMask->PostEditChange();
	}
	UTexture2D* Ratio = nullptr;
	if (!Manifest.RatioFile.IsEmpty())
	{
		TArray64<uint8> RatioBytes;
		int32 RatioWidth = 0, RatioHeight = 0;
		if (!DecodePng(Manifest.Directory / Manifest.RatioFile, ERGBFormat::BGRA, 8, RatioBytes, RatioWidth, RatioHeight))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.RatioFile);
			return false;
		}
		// Uncompressed: block compression would put steps of about 5 % in a texture whose job is small ratios.
		Ratio = MakeTexture(TEXT("T_DetailRatio"), RatioWidth, RatioHeight, TSF_BGRA8, RatioBytes.GetData(), false, State->Packages, TC_VectorDisplacementmap);
	}
	UTexture2D* Grain = nullptr;
	if (!Manifest.GrainFile.IsEmpty())
	{
		TArray64<uint8> GrainBytes;
		int32 GrainWidth = 0, GrainHeight = 0;
		if (!DecodePng(Manifest.Directory / Manifest.GrainFile, ERGBFormat::Gray, 8, GrainBytes, GrainWidth, GrainHeight))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.GrainFile);
			return false;
		}
		Grain = MakeTexture(TEXT("T_Grain"), GrainWidth, GrainHeight, TSF_G8, GrainBytes.GetData(), false, State->Packages, TC_Grayscale);
	}
	UTexture2D* Survey = nullptr;
	if (!Manifest.SurveyFile.IsEmpty())
	{
		TArray64<uint8> SurveyBytes;
		int32 SurveyWidth = 0, SurveyHeight = 0;
		const ERGBFormat Format = Manifest.bSurveyWeighted ? ERGBFormat::BGRA : ERGBFormat::Gray;
		if (!DecodePng(Manifest.Directory / Manifest.SurveyFile, Format, 8, SurveyBytes, SurveyWidth, SurveyHeight))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.SurveyFile);
			return false;
		}
		// A virtual texture: at a centimetre a pixel the file is hundreds of megabytes, and only the pages in view are resident.
		const uint8 Neutral = uint8(Manifest.SurveyZero);
		// Virtual-texture padding carries the same neutral log and zero weight as missing source pixels.
		Survey = MakeTexture(TEXT("T_SurveyDetail"), SurveyWidth, SurveyHeight, Manifest.bSurveyWeighted ? TSF_BGRA8 : TSF_G8,
			SurveyBytes.GetData(), false, State->Packages, Manifest.bSurveyWeighted ? TC_VectorDisplacementmap : TC_Grayscale, true,
			Manifest.bSurveyWeighted ? FColor(Neutral, Neutral, Neutral, 0) : FColor::Black);
	}
	UTexture2D* OrthoMasks = nullptr;
	UTexture2D* OrthoColour = nullptr;
	UTexture2D* FallbackWeights = nullptr;
	if (!Manifest.OrthoMasksFile.IsEmpty())
	{
		TArray64<uint8> Bytes;
		int32 Width = 0, Height = 0;
		if (!DecodePng(Manifest.Directory / Manifest.OrthoMasksFile, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.OrthoMasksFile);
			return false;
		}
		OrthoMasks = MakeTexture(TEXT("T_OrthoMasks"), Width, Height, TSF_BGRA8, Bytes.GetData(), false, State->Packages, TC_VectorDisplacementmap, true);
		if (!DecodePng(Manifest.Directory / Manifest.OrthoColourFile, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.OrthoColourFile);
			return false;
		}
		OrthoColour = MakeTexture(TEXT("T_OrthoColour"), Width, Height, TSF_BGRA8, Bytes.GetData(), true, State->Packages);
		if (Manifest.FallbackWeightsFile.IsEmpty() || !DecodePng(Manifest.Directory / Manifest.FallbackWeightsFile, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("native masks need original fallback weights: rebuild the pipeline"));
			return false;
		}
		FallbackWeights = MakeTexture(TEXT("T_SurfaceFallback"), Width, Height, TSF_BGRA8, Bytes.GetData(), false, State->Packages, TC_VectorDisplacementmap);
	}
	UTexture2D* RootBoundary = OrthoMasks && OrthoColour && !Manifest.bProcfillSurfaceOverride ? MakeRootBoundary(OrthoMasks, OrthoColour, State->Packages) : nullptr;
	UTexture2D* RootFallback = nullptr;
	if (Manifest.bProcfillSurfaceOverride)
	{
		const int32 Vertices = Manifest.Tile.Vertices;
		TArray64<FColor> Resolved;
		Resolved.Init(FColor(0, 0, 0, 255), int64(Vertices) * Vertices);
		for (const FLayer& Layer : Manifest.Layers)
			for (int64 Index = 0; Index < Resolved.Num(); ++Index)
			{
				if (Layer.Name == GrassLayer) Resolved[Index].R = Layer.Weights[Index];
				else if (Layer.Name == PavedLayer) Resolved[Index].G = Layer.Weights[Index];
				else if (Layer.Name == SoilLayer) Resolved[Index].B = Layer.Weights[Index];
			}
		RootFallback = MakeTexture(TEXT("T_TurfRootFallback"), Vertices, Vertices, TSF_BGRA8, reinterpret_cast<const uint8*>(Resolved.GetData()), false, State->Packages, TC_VectorDisplacementmap);
	}
	else if (FallbackWeights)
	{
		const uint8* Bytes = FallbackWeights->Source.LockMipReadOnly(0, 0, 0);
		RootFallback = MakeTexture(TEXT("T_TurfRootFallback"), int32(FallbackWeights->Source.GetSizeX()), int32(FallbackWeights->Source.GetSizeY()), TSF_BGRA8, Bytes, false, State->Packages, TC_VectorDisplacementmap);
		FallbackWeights->Source.UnlockMip(0, 0, 0);
	}
	if (RootFallback)
	{
		RootFallback->AddressX = TA_Clamp;
		RootFallback->AddressY = TA_Clamp;
		RootFallback->NeverStream = true;
		RootFallback->MipGenSettings = TMGS_NoMipmaps;
		RootFallback->PostEditChange();
	}
	UTexture2D* ProcfillDebug = nullptr;
	if (Manifest.bProcfillDebugView && !Manifest.ProcfillDebugFile.IsEmpty())
	{
		const FString& File = Manifest.ProcfillDebugFile;
		TArray64<uint8> Bytes;
		int32 Width = 0, Height = 0;
		if (!DecodePng(Manifest.Directory / File, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode procfill mask %s"), *File);
			return false;
		}
		ProcfillDebug = MakeTexture(TEXT("T_ProcfillDebug"),
			Width, Height, TSF_BGRA8, Bytes.GetData(), false, State->Packages, TC_VectorDisplacementmap);
		ProcfillDebug->Filter = TF_Nearest;
	}
	const TArray<uint8> Noise = DetailNoise();
	UTexture2D* Detail = MakeTexture(TEXT("T_Detail"), DetailPixels, DetailPixels, TSF_G8, Noise.GetData(), false, State->Packages);
	for (FLayer& Layer : Manifest.Layers)
	{
		const FString Name = Layer.Name.ToString();
		const FScan& Scan = Layer.Scan;
		Layer.Colour = MakeTexture(TEXT("T_") + Name + TEXT("_Colour"), Scan.Width, Scan.Height, TSF_BGRA8, Scan.Colour.GetData(), true, State->Packages);
		Layer.Normal = MakeTexture(TEXT("T_") + Name + TEXT("_Normal"), Scan.Width, Scan.Height, TSF_BGRA8, Scan.Normal.GetData(), false, State->Packages, TC_Normalmap);
		Layer.Rough = MakeTexture(TEXT("T_") + Name + TEXT("_Rough"), Scan.Width, Scan.Height, TSF_G8, Scan.Rough.GetData(), false, State->Packages);
		Layer.Relief = MakeTexture(TEXT("T_") + Name + TEXT("_Relief"), Scan.Width, Scan.Height, TSF_G8, Scan.Relief.GetData(), false, State->Packages);
	}
	UTexture2D* ColourCondition = nullptr;
	if (bCalibratedTurf)
	{
		TArray64<uint8> Pixels = MoveTemp(VerifiedControlPixels.FindChecked(Manifest.Turf.ColourConditionFile));
		ColourCondition = MakeTexture(TEXT("T_TurfColourCondition"), Manifest.Turf.ControlPixels, Manifest.Turf.ControlPixels, TSF_BGRA8, Pixels.GetData(), false, State->Packages, TC_VectorDisplacementmap);
	}
	UTexture2D* Growth = nullptr;
	if (!Manifest.Turf.GrowthFile.IsEmpty())
	{
		TArray64<uint8> Bytes;
		int32 Width = 0, Height = 0;
		if (bCalibratedTurf)
		{
			Bytes = MoveTemp(VerifiedControlPixels.FindChecked(Manifest.Turf.GrowthFile));
			Width = Height = Manifest.Turf.ControlPixels;
		}
		else if (!DecodePng(Manifest.Directory / Manifest.Turf.GrowthFile, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.Turf.GrowthFile);
			return false;
		}
		Growth = MakeTexture(TEXT("T_TurfGrowth"), Width, Height, TSF_BGRA8, Bytes.GetData(), false, State->Packages, TC_VectorDisplacementmap);
		// Grass maps need the full control before pixel streaming demand exists.
		Growth->NeverStream = true;
		Growth->PostEditChange();
	}
	UTexture2D* Condition = nullptr;
	if (!Manifest.Turf.ConditionFile.IsEmpty())
	{
		TArray64<uint8> Bytes;
		int32 Width = 0, Height = 0;
		if (bCalibratedTurf)
		{
			Bytes = MoveTemp(VerifiedControlPixels.FindChecked(Manifest.Turf.ConditionFile));
			Width = Height = Manifest.Turf.ControlPixels;
		}
		else if (!DecodePng(Manifest.Directory / Manifest.Turf.ConditionFile, ERGBFormat::BGRA, 8, Bytes, Width, Height))
		{
			UE_LOG(LogEnvGen, Error, TEXT("cannot decode %s"), *Manifest.Turf.ConditionFile);
			return false;
		}
		Condition = MakeTexture(TEXT("T_TurfCondition"), Width, Height, TSF_BGRA8, Bytes.GetData(), false, State->Packages, TC_VectorDisplacementmap);
		// Vertex mip-zero reads cannot rely on pixel-driven streaming demand.
		Condition->NeverStream = true;
		Condition->PostEditChange();
	}
	UTexture2D* NearCondition = nullptr;
	if (bCalibratedTurf)
	{
		const TArray64<uint8>& Pixels = VerifiedControlPixels.FindChecked(Manifest.Turf.NearConditionFile);
		NearCondition = MakeTexture(TEXT("T_TurfNearCondition"), Manifest.Turf.ControlPixels, Manifest.Turf.ControlPixels,
			TSF_BGRA8, Pixels.GetData(), false, State->Packages, TC_VectorDisplacementmap);
		// Near physical response samples mip zero in the vertex stage, without pixel streaming demand.
		NearCondition->NeverStream = true;
		NearCondition->MipGenSettings = TMGS_SimpleAverage;
		NearCondition->LODBias = 0;
		NearCondition->PostEditChange();
	}
	const FLawnTextures Lawn = MakeLawnTextures(Manifest.Turf, ColourCondition, State->Packages);
	TArray<ULandscapeGrassType*> GrassTypes;
	if (Manifest.Layers.ContainsByPredicate([](const FLayer& Layer) { return Layer.Name == GrassLayer; }))
	{
		if (Manifest.Turf.Varieties.IsEmpty() || !Growth)
		{
			UE_LOG(LogEnvGen, Error, TEXT("the manifest has a grass class and no turf or growth map: rebuild the pipeline"));
			return false;
		}
		for (int32 Index = 0; Index < Manifest.Turf.Varieties.Num(); ++Index)
		{
			const FTuftVariety& Tuft = Manifest.Turf.Varieties[Index];
			ULandscapeGrassType* GrassType = NewAsset<ULandscapeGrassType>(TEXT("LGT_Grass_") + Tuft.Name.ToString(), State->Packages);
			GrassTypes.Add(GrassType);
			FGrassVariety& Variety = GrassType->GrassVarieties.AddDefaulted_GetRef();
			Variety.GrassMesh = MakeGrassTuft(MakeBladeMaterial(Macro, Growth, Condition, NearCondition, RootBoundary, RootFallback, StreetscapeMask, Lawn, Manifest, Tuft, State->Packages), Tuft, Manifest.Turf.BladeColours, Index, State->Packages);
			if (!Variety.GrassMesh) return false;
			Variety.GrassDensity = FPerPlatformFloat(Tuft.DensityPer100M2);
			Variety.StartCullDistance = FPerPlatformInt(Tuft.StartCullCm);
			Variety.EndCullDistance = FPerPlatformInt(Tuft.EndCullCm);
			// The near material must retain its collapse until the instance is culled, including scaled cull distances.
			Variety.InstanceWorldPositionOffsetDisableDistance = Tuft.Name == FName(TEXT("near")) ? 0 : 2500;
			Variety.Scaling = EGrassScaling::Uniform;
			Variety.ScaleX = FFloatInterval(Tuft.ScaleMin, Tuft.ScaleMax);
			Variety.bCastDynamicShadow = Tuft.bCastsShadow;
			Variety.RandomRotation = true;
			Variety.bUseGrid = false;
			Variety.AlignToSurface = true;
		}
	}
	UTexture2D* ProcfillGrowth = !Manifest.ProcfillGrowthFile.IsEmpty() && Manifest.ProcfillGrowthFile == Manifest.Turf.GrowthFile ? Growth : nullptr;
	UMaterial* Material = MakeGroundMaterial(Macro, Ratio, Survey, OrthoMasks, OrthoColour, FallbackWeights, Grain, Lawn, RootBoundary, RootFallback, StreetscapeMask, ProcfillGrowth, ProcfillDebug, Manifest, Detail, Growth, Manifest.Tile.Vertices - 1, Manifest.Tile.Scale.X, Manifest.AlbedoScale, Manifest.Layers, GrassTypes, State->Packages);
	for (FLayer& Layer : Manifest.Layers)
	{
		Layer.Info = NewAsset<ULandscapeLayerInfoObject>(TEXT("LI_") + Layer.Name.ToString(), State->Packages);
		Layer.Info->SetLayerName(Layer.Name, false);
	}

	const int32 GroundStencil = int32(Manifest.StencilClasses->GetNumberField(TEXT("ground")));
	State->Landscape = ImportLandscape(State->World, TEXT("EnvGenLandscape"), Manifest.Tile, State->HeightBytes, Material, GroundStencil, Manifest.Layers);
	// Terrain relief is static; its material offset does not require a shadow-cache invalidation each frame.
	State->Landscape->ShadowCacheInvalidationBehavior = EShadowCacheInvalidationBehavior::Rigid;
	for (ULandscapeComponent* Component : State->Landscape->LandscapeComponents)
	{
		Component->ShadowCacheInvalidationBehavior = EShadowCacheInvalidationBehavior::Rigid;
		Component->MarkRenderStateDirty();
	}
	if (Manifest.Surround)
	{
		UTexture2D* SurroundColour = MakeTexture(TEXT("T_SurroundColour"), SurroundColourSize.X, SurroundColourSize.Y, TSF_BGRA8, SurroundColourBytes.GetData(), true,
			State->Packages);
		UMaterial* SurroundMaterial = MakeSurroundMaterial(SurroundColour, Manifest.Surround->Vertices - 1, Manifest.AlbedoScale, State->Packages);
		State->Surround = ImportLandscape(State->World, TEXT("EnvGenSurround"), *Manifest.Surround, SurroundHeightBytes, SurroundMaterial, GroundStencil, TArray<FLayer>());
	}
	UMaterial* ContextMaterial = nullptr;
	if (!GeometryColourBytes.IsEmpty())
	{
		UTexture2D* Image = MakeTexture(TEXT("T_ContextGeometryColour"), GeometryWidth, GeometryHeight, TSF_BGRA8, GeometryColourBytes.GetData(), true, State->Packages);
		ContextMaterial = MakeSurroundMaterial(Image, Manifest.Surround->Vertices - 1, Manifest.AlbedoScale, State->Packages, true);
	}
	if (!BuildEnvGenContext(State->World, ManifestPath, ContextMaterial, State->Packages, State->ContextGeometry, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("context geometry: %s"), *Error);
		return false;
	}
	if (Manifest.Surround)
	{
		AddHorizon(State->World, *Manifest.Surround, SurroundHeightBytes, SurroundColourBytes, Manifest.AlbedoScale, State->Packages);
	}
	else
	{
		AddHorizon(State->World, Manifest.Tile, State->HeightBytes, MacroBytes, Manifest.AlbedoScale, State->Packages);
	}
	if (!State->Trees.IsEmpty())
	{
		State->TreeActor = AddTrees(State->World, Manifest, State->HeightBytes, State->Trees, TreeMeshes, State->TreesPlaced);
	}
	if (!State->Buildings.IsEmpty())
	{
		UMaterial* BuildingMaterial = MakeBuildingMaterial(Manifest.RoofRoughness, State->Packages);
		State->BuildingActors = AddBuildings(State->World, Manifest, State->HeightBytes, State->Buildings, BuildingMaterial, State->Packages, State->BuildingsPlaced);
	}
	if (!BuildEnvGenStreetscape(State->World, ManifestPath,
		StreetscapeHeight,
		State->Packages, State->StreetscapeActors, State->StreetscapeReceipt, Error, Manifest.GridToWorldYawDeg))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	State->StreetscapeReceipt->SetNumberField(TEXT("streetscape_lod0_components"),
		LockEnvGenStreetscapeTerrainLOD(State->Landscape, State->StreetscapeActors));
	if (!AddEnvGenAtmosphere(State->World, Manifest.Lighting, State->Packages, Error))
	{
		UE_LOG(LogEnvGen, Error, TEXT("%s"), *Error);
		return false;
	}
	AddSiteInfo(State->World, Manifest);
	APlayerStart* PlayerStart = State->World->SpawnActor<APlayerStart>(FVector(0, 0, 150), FRotator::ZeroRotator);
	PlayerStart->SetActorLabel(TEXT("EnvGenPlayerStart"));
	State->World->GetWorldSettings()->DefaultGameMode = GameMode;
	for (UPackage* Package : State->Packages)
	{
		ForEachObjectWithPackage(Package, [&](UObject* Object)
		{
			if (UMaterial* Generated = Cast<UMaterial>(Object))
			{
				State->MaterialErrors += CompileErrors(Generated);
			}
			return true;
		});
	}
	return true;
}

bool FEnvGenLevelBuild::Finish(float DeltaSeconds, bool& bSucceeded)
{
	State->Waited += DeltaSeconds;
	++State->Frames;
	const bool bMerged = State->Frames > MinMergeFrames && State->Landscape->IsUpToDate() && (!State->Surround || State->Surround->IsUpToDate());
	if (!bMerged && State->Waited < MergeTimeoutSeconds)
	{
		return false;
	}

	const FManifest& Manifest = State->Manifest;
	int32 Missed = 0;
	TArray<const AActor*> Standing;
	Standing.Add(State->TreeActor);
	Standing.Append(State->BuildingActors);
	Standing.Append(State->StreetscapeActors);
	const double WorstCm = WorstSurfaceErrorCm(State->World, Manifest, State->HeightBytes, Standing, Missed);
	const int32 Components = State->Landscape->LandscapeComponents.Num();
	const int32 TargetLayers = State->Landscape->GetTargetLayers().Num();
	const int32 WeightError = WorstWeightError(State->Landscape, Manifest);
	const bool bSurfaceOk = Missed == 0 && WorstCm <= SurfaceToleranceCm;
	const bool bWeightsOk = TargetLayers == Manifest.Layers.Num() && WeightError <= WeightTolerance;
	int32 TreesChecked = 0, TreesMissed = 0;
	const double TreeTopCm = State->TreeActor ? WorstTreeTopErrorCm(State->TreeActor, Manifest, State->HeightBytes, State->Trees, TreesChecked, TreesMissed) : 0;
	const bool bTreesOk = State->TreesPlaced == State->Trees.Num() && TreesMissed == 0 && TreeTopCm <= SurfaceToleranceCm;
	int32 BuildingsChecked = 0, BuildingsMissed = 0;
	const double BuildingTopCm = State->Buildings.IsEmpty() ? 0 : WorstBuildingTopErrorCm(State->World, Manifest, State->Buildings, State->TreeActor, State->StreetscapeActors, BuildingsChecked, BuildingsMissed);
	int32 BuildingNaniteMeshes = 0;
	for (AActor* Actor : State->BuildingActors)
	{
		const UStaticMesh* Mesh = CastChecked<AStaticMeshActor>(Actor)->GetStaticMeshComponent()->GetStaticMesh();
		BuildingNaniteMeshes += Mesh->HasValidNaniteData() ? 1 : 0;
	}
	const bool bBuildingsOk = State->BuildingsPlaced == State->Buildings.Num() && BuildingsMissed == 0 && BuildingTopCm <= SurfaceToleranceCm
		&& BuildingNaniteMeshes == State->BuildingActors.Num();
	TSharedRef<FJsonObject> Receipt = MakeShared<FJsonObject>();
	FString ContextError;
	const bool bContextOk = FinishEnvGenContext(State->Surround, State->ContextGeometry, Receipt, ContextError);
	Receipt->SetBoolField(TEXT("context_geometry_ok"), bContextOk);
	Receipt->SetStringField(TEXT("context_geometry_error"), ContextError);
	bool bPlacementOk = true;
	if (Manifest.GridToWorldYawDeg != 0)
	{
		const FQuat Yaw(FVector::UpVector, FMath::DegreesToRadians(Manifest.GridToWorldYawDeg));
		for (TActorIterator<AActor> It(State->World); It; ++It)
		{
			AActor* Actor = *It;
			if (!Actor->GetRootComponent() || Actor->GetAttachParentActor()) continue;
			const FVector Location = Yaw.RotateVector(Actor->GetActorLocation());
			const FQuat Rotation = Yaw * Actor->GetActorQuat();
			Actor->SetActorLocationAndRotation(Location, Rotation, false, nullptr, ETeleportType::TeleportPhysics);
			if (!Actor->GetActorLocation().Equals(Location, 0.01) || !Actor->GetActorQuat().Equals(Rotation, 1.e-6))
			{
				UE_LOG(LogEnvGen, Error, TEXT("failed true-north placement for %s"), *Actor->GetName());
				bPlacementOk = false;
			}
		}
		int32 RotatedMissed = 0;
		const double RotatedError = WorstSurfaceErrorCm(State->World, Manifest, State->HeightBytes, Standing, RotatedMissed, Yaw);
		bPlacementOk &= RotatedMissed == 0 && RotatedError <= SurfaceToleranceCm;
		Receipt->SetNumberField(TEXT("rotated_surface_points_missed"), RotatedMissed);
		Receipt->SetNumberField(TEXT("rotated_surface_worst_error_cm"), RotatedError);
	}
	const bool bSaved = bContextOk && bPlacementOk && UEditorLoadingAndSavingUtils::SavePackages(State->Packages, false) && UEditorLoadingAndSavingUtils::SaveMap(State->World, State->MapPath);
	const bool bMaterialsOk = State->MaterialErrors == 0;
	bSucceeded = bMerged && bSurfaceOk && bWeightsOk && bMaterialsOk && bTreesOk && bBuildingsOk && bSaved;

	Receipt->Values.Append(State->StreetscapeReceipt->Values);
	Receipt->SetStringField(TEXT("map"), State->MapPath);
	Receipt->SetStringField(TEXT("game_mode"), GetPathNameSafe(State->World->GetWorldSettings()->DefaultGameMode.Get()));
	Receipt->SetNumberField(TEXT("grid_to_world_yaw_deg"), Manifest.GridToWorldYawDeg);
	Receipt->SetBoolField(TEXT("placement_ok"), bPlacementOk);
	Receipt->SetStringField(TEXT("engine"), FEngineVersion::Current().ToString());
	Receipt->SetNumberField(TEXT("landscape_components"), Components);
	Receipt->SetNumberField(TEXT("surround_components"), State->Surround ? State->Surround->LandscapeComponents.Num() : 0);
	Receipt->SetBoolField(TEXT("edit_layers_merged"), bMerged);
	Receipt->SetNumberField(TEXT("merge_seconds"), State->Waited);
	Receipt->SetNumberField(TEXT("surface_points_missed"), Missed);
	Receipt->SetNumberField(TEXT("surface_worst_error_cm"), WorstCm);
	Receipt->SetNumberField(TEXT("surface_tolerance_cm"), SurfaceToleranceCm);
	Receipt->SetBoolField(TEXT("surface_ok"), bSurfaceOk);
	Receipt->SetNumberField(TEXT("target_layers"), TargetLayers);
	Receipt->SetNumberField(TEXT("weights_worst_error"), WeightError);
	Receipt->SetNumberField(TEXT("weights_tolerance"), WeightTolerance);
	Receipt->SetBoolField(TEXT("weights_ok"), bWeightsOk);
	Receipt->SetNumberField(TEXT("material_compile_errors"), State->MaterialErrors);
	Receipt->SetBoolField(TEXT("materials_ok"), bMaterialsOk);
	Receipt->SetNumberField(TEXT("trees_in_inventory"), State->Trees.Num());
	Receipt->SetNumberField(TEXT("trees_placed"), State->TreesPlaced);
	Receipt->SetNumberField(TEXT("trees_traced"), TreesChecked);
	Receipt->SetNumberField(TEXT("trees_traces_missed"), TreesMissed);
	Receipt->SetNumberField(TEXT("tree_top_worst_shortfall_cm"), TreeTopCm);
	Receipt->SetBoolField(TEXT("trees_ok"), bTreesOk);
	Receipt->SetNumberField(TEXT("buildings_in_inventory"), State->Buildings.Num());
	Receipt->SetNumberField(TEXT("buildings_placed"), State->BuildingsPlaced);
	Receipt->SetNumberField(TEXT("buildings_traced"), BuildingsChecked);
	Receipt->SetNumberField(TEXT("buildings_traces_missed"), BuildingsMissed);
	Receipt->SetNumberField(TEXT("building_top_worst_error_cm"), BuildingTopCm);
	TArray<TSharedPtr<FJsonValue>> BuildingTerrainLifts;
	for (const FBuilding& Building : State->Buildings) { BuildingTerrainLifts.Add(MakeShared<FJsonValueNumber>(Building.TerrainLiftCm)); }
	Receipt->SetArrayField(TEXT("building_terrain_lift_cm"), BuildingTerrainLifts);
	Receipt->SetNumberField(TEXT("building_meshes"), State->BuildingActors.Num());
	Receipt->SetNumberField(TEXT("building_nanite_meshes"), BuildingNaniteMeshes);
	Receipt->SetBoolField(TEXT("buildings_ok"), bBuildingsOk);
	Receipt->SetBoolField(TEXT("saved"), bSaved);
	Receipt->SetBoolField(TEXT("succeeded"), bSucceeded);
	FString Json;
	FJsonSerializer::Serialize(Receipt, TJsonWriterFactory<>::Create(&Json));
	FFileHelper::SaveStringToFile(Json, *(FPaths::ProjectSavedDir() / TEXT("EnvGen") / TEXT("build_receipt.json")));

	UE_LOG(LogEnvGen, Display, TEXT("%s: %d components, merged=%d, surface worst error %.2f cm (%d missed), %d layers with worst weight error %d of 255, saved=%d"), *State->MapPath,
		Components, bMerged, WorstCm, Missed, TargetLayers, WeightError, bSaved);
	if (!bSucceeded)
	{
		UE_LOG(LogEnvGen, Error, TEXT("the level build failed its checks; see Saved/EnvGen/build_receipt.json"));
	}
	return true;
}
