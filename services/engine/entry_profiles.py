"""Plantillas de boleta por cuenta/modo; nunca contienen una orden ni una autorización."""
import unicodedata
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

import database as db
import risk_manager as risk


class Profile(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    id: UUID
    name: str = Field(min_length=1, max_length=32)
    order_type: Literal["LIMIT", "MARKET"]
    sizing_mode: Literal["by_trigger", "by_size"]
    risk_pct: float = Field(strict=True, gt=0, le=50)
    leverage: int = Field(strict=True, ge=1, le=125)
    dist_pct: float = Field(strict=True, gt=0, le=50)
    num_recompras: int = Field(strict=True, ge=0, le=2)
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"]
    trailing: bool = Field(strict=True)
    unload: bool = Field(strict=True)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, name):
        name = unicodedata.normalize("NFC", " ".join(name.split()))
        if not name or not name.isprintable():
            raise ValueError("Nombre de perfil inválido.")
        return name

    @model_validator(mode="after")
    def check_exits(self):
        if self.unload and not self.num_recompras:
            raise ValueError("La descarga requiere recompras.")
        return self


class Profiles(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0, strict=True)
    items: list[Profile] = Field(max_length=20)
    default_id: UUID | None = None

    @model_validator(mode="after")
    def unique(self):
        ids = {item.id for item in self.items}
        if len({item.name.casefold() for item in self.items}) != len(self.items) or len(ids) != len(self.items):
            raise ValueError("Los nombres e identificadores deben ser únicos.")
        if self.default_id is not None and self.default_id not in ids:
            raise ValueError("El perfil predeterminado no existe en la lista.")
        return self


def read() -> Profiles | None:
    try:
        return Profiles.model_validate_json(db.get_setting("profiles:" + risk.account(), '{"revision":0,"items":[]}'))
    except ValidationError:
        # Un catálogo ilegible no debe impedir consultar posiciones ni acceder a Emergencia.
        return None


def save(request: Profiles):
    # guarded_write serializa las escrituras y comprueba la sesión del motor.
    current = read()
    if current is None:
        raise HTTPException(409, "Perfiles ilegibles. Revisa los datos del motor antes de sobrescribirlos.")
    if request.revision != current.revision:
        raise HTTPException(409, "Los perfiles cambiaron. Cierra el diálogo y revisa la lista actualizada.")
    updated = request.model_copy(update={"revision": request.revision + 1})
    db.set_setting("profiles:" + risk.account(), updated.model_dump_json())
    return updated
