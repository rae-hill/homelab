# rustical — feature aggregate. Preserves the `nixos.rustical` import name.
{ inputs, ... }:
{
  flake.modules.nixos.rustical = {
    imports = with inputs.self.modules.nixos; [
      rustical-service
    ];
  };
}
