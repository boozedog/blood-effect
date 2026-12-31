{
  description = "Blood Effect — deterministic WebAssembly effect runtime written in Blood";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nix-blood.url = "github:boozedog/nix-blood";
    nix-blood.inputs.nixpkgs.follows = "nixpkgs";
    systems.url = "github:nix-systems/default-linux";
  };

  outputs =
    {
      nixpkgs,
      nix-blood,
      systems,
      ...
    }:
    let
      inherit (nixpkgs) lib;

      eachSystem = lib.genAttrs (import systems);

      # Only package inputs that affect the Blood gate: README/docs/CI/flake
      # changes must not bust the check cache.
      cleanSrc = builtins.path {
        path = ./.;
        name = "blood-effect-source";
        filter =
          path: _type:
          let
            root = toString ./.;
            rel = lib.removePrefix (root + "/") (toString path);
          in
          rel == "."
          || rel == "package.blood"
          || rel == "blood-lint.json"
          || rel == "src"
          || lib.hasPrefix "src/" rel;
      };
    in
    {
      checks = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          pkgSet = nix-blood.packages.${system};
        in
        {
          blood-gate =
            nix-blood.lib.mkBloodCheck
              {
                inherit pkgs;
                inherit (pkgSet) blood blood-gate;
              }
              {
                pname = "blood-effect";
                src = cleanSrc;
              };
        }
      );

      devShells = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          pkgSet = nix-blood.packages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgSet.blood
              pkgSet.blood-gate
              pkgSet.blood-lint-config
              pkgs.binaryen
              pkgs.nixfmt
              pkgs.deadnix
              pkgs.statix
            ];
          };
        }
      );
    };
}
