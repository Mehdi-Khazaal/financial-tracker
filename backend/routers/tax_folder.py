"""The choices behind a year's tax folder.

The folder is an organiser built on the client from the ledger. This route only
keeps what the person decided: which lines belong in it and which papers have
arrived. It never reads or changes a transaction.
"""

from typing import Annotated, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from models.auth import User
from models.database import TaxFolderChoice, get_db
from utils.auth import get_current_user

router = APIRouter(prefix="/tax-folder", tags=["tax folder"])

# Far above any real folder; stops one account filling the table.
MAX_CHOICES = 2000

Year = Annotated[int, Path(ge=2000, le=2100)]
# Group (g), item (i) or document (d), then the section and what it names.
ChoiceKey = Annotated[str, StringConstraints(max_length=200, pattern=r"^[gid]:[a-z0-9]+:.+$")]


class TaxFolderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Null forgets the choice, so the app's suggestion stands again.
    choices: Dict[ChoiceKey, Optional[bool]] = Field(min_length=1, max_length=500)


class TaxFolderOut(BaseModel):
    year: int
    choices: Dict[str, bool]


def _rows(db: Session, user_id: int, year: int) -> dict[str, TaxFolderChoice]:
    rows = db.query(TaxFolderChoice).filter(
        TaxFolderChoice.user_id == user_id, TaxFolderChoice.year == year,
    ).all()
    return {row.key: row for row in rows}


def _out(year: int, rows: dict[str, TaxFolderChoice]) -> TaxFolderOut:
    return TaxFolderOut(year=year, choices={key: row.value for key, row in sorted(rows.items())})


@router.get("/{year}", response_model=TaxFolderOut)
def read_tax_folder(year: Year, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    return _out(year, _rows(db, current_user.id, year))


@router.patch("/{year}", response_model=TaxFolderOut)
def update_tax_folder(
    year: Year, body: TaxFolderUpdate,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    rows = _rows(db, current_user.id, year)
    for key, value in body.choices.items():
        row = rows.get(key)
        if value is None:
            if row is not None:
                db.delete(rows.pop(key))
        elif row is not None:
            row.value = value
        else:
            rows[key] = TaxFolderChoice(user_id=current_user.id, year=year, key=key, value=value)
            db.add(rows[key])
    if len(rows) > MAX_CHOICES:
        db.rollback()
        raise HTTPException(status_code=400, detail="This tax folder has too many choices saved.")
    answer = _out(year, rows)
    try:
        db.commit()
    except IntegrityError:
        # The same line was first answered by two requests at once.
        db.rollback()
        raise HTTPException(status_code=409, detail="This was changed somewhere else. Try again.")
    return answer
