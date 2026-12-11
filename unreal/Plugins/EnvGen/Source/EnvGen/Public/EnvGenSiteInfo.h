#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Info.h"
#include "EnvGenSiteInfo.generated.h"

/** The tag on generated actors that stand on the ground (trees): whatever asks where the ground is looks past them. */
inline FName EnvGenStandingTag()
{
	return FName(TEXT("EnvGenStanding"));
}

/**
 * Where this level is on Earth, and which stencil value means what.
 * Written by the level build from the manifest; one per level, always named "EnvGenSiteInfo".
 *
 * The source grid is X north, Y east, Z up in centimetres, centred on the tile.
 * GridToWorldYawDeg rotates that grid around the same origin into the saved world.
 */
UCLASS()
class ENVGEN_API AEnvGenSiteInfo : public AInfo
{
	GENERATED_BODY()

public:
	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	FString ProjectedCrs;

	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double OriginEastingM = 0;

	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double OriginNorthingM = 0;

	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double OriginLatitudeDeg = 0;

	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double OriginLongitudeDeg = 0;

	/** Height of world Z = 0, in the vertical datum below. */
	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double OriginHeightM = 0;

	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	FString VerticalDatum;

	/** Bearing of true north measured from grid north, positive towards grid east. */
	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double TrueNorthFromGridNorthDeg = 0;

	/** Zero for walkthrough maps, minus the true-north bearing for flight maps. */
	UPROPERTY(VisibleAnywhere, Category = "Georeference")
	double GridToWorldYawDeg = 0;

	/** Side of the square tile, centred on the world origin. */
	UPROPERTY(VisibleAnywhere, Category = "Site")
	double TileSizeCm = 0;

	UPROPERTY(VisibleAnywhere, Category = "Site")
	TMap<FName, int32> StencilClasses;

	static AEnvGenSiteInfo* Find(const UWorld* World);
};
