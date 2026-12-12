"""Prices used to turn recorded usage into cost: read and edit pricing.toml."""

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import pricing_edit

router = APIRouter(prefix="/api/pricing")


class PricingUpdate(BaseModel):
    sections: dict[str, dict[str, Any]]


@router.get("")
def get_pricing() -> dict:
    return pricing_edit.read()


@router.put("")
def put_pricing(body: PricingUpdate) -> dict:
    try:
        return pricing_edit.write(body.sections)
    except pricing_edit.PricingError as e:
        raise HTTPException(400, str(e)) from e
