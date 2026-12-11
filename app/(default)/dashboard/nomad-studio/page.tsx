"use client";

import { StudioControlCenter } from "./components/StudioControlCenter";

// Accès : garde serveur dans layout.tsx (requireAdminPage) ; l'API revérifie la session et le droit administrateur.
export default function NomadStudioPage() {
  return <StudioControlCenter />;
}
