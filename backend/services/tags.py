"""Tags on transactions.

The user types a word and it is a tag; typing it again, in any case, is the
same tag. One that ends up on nothing is deleted, so there is nothing to tidy.
Everything here stages; the caller commits.
"""

from __future__ import annotations

import re
from typing import Iterable

from sqlalchemy import func
from sqlalchemy.orm import Session

from models.auth import lock_user
from models.database import Tag, Transaction, TransactionTag

MAX_TAG_LENGTH = 40
MAX_TAGS = 10


class InvalidTag(ValueError):
    """The tags cannot be saved; the message is for the user."""


def clean_names(names: Iterable[str]) -> list[str]:
    seen: dict[str, str] = {}
    for raw in names:
        name = re.sub(r"\s+", " ", (raw or "").strip().lstrip("#")).strip()
        if not name:
            continue
        if len(name) > MAX_TAG_LENGTH:
            raise InvalidTag(f"A tag can be at most {MAX_TAG_LENGTH} characters.")
        seen.setdefault(name.lower(), name)
    if len(seen) > MAX_TAGS:
        raise InvalidTag(f"A transaction can have at most {MAX_TAGS} tags.")
    return list(seen.values())


def set_for_transaction(db: Session, user_id: int, transaction: Transaction, names: Iterable[str]) -> None:
    """Give the transaction exactly these tags, making the ones that are new."""
    wanted = clean_names(names)
    lock_user(db, user_id)
    existing = {
        tag.name.lower(): tag
        for tag in db.query(Tag).filter(Tag.user_id == user_id, func.lower(Tag.name).in_([n.lower() for n in wanted])).all()
    } if wanted else {}
    tags = []
    for name in wanted:
        tag = existing.get(name.lower())
        if tag is None:
            tag = Tag(user_id=user_id, name=name)
            db.add(tag)
        tags.append(tag)
    db.flush()

    keep = {tag.id for tag in tags}
    have = {link.tag_id for link in transaction.tag_links}
    db.query(TransactionTag).filter(
        TransactionTag.transaction_id == transaction.id, TransactionTag.tag_id.notin_(keep),
    ).delete(synchronize_session=False)
    for tag in tags:
        if tag.id not in have:
            db.add(TransactionTag(tag_id=tag.id, transaction_id=transaction.id, user_id=user_id))
    db.flush()
    db.expire(transaction, ["tag_links"])
    prune(db, user_id)


def prune(db: Session, user_id: int) -> None:
    db.query(Tag).filter(
        Tag.user_id == user_id, Tag.id.notin_(db.query(TransactionTag.tag_id).filter(TransactionTag.user_id == user_id)),
    ).delete(synchronize_session=False)


def listed(db: Session, user_id: int) -> list[tuple[str, int]]:
    """Every tag in use with how many transactions carry it, most used first."""
    count = func.count(TransactionTag.transaction_id)
    return [
        (name, int(uses))
        for name, uses in db.query(Tag.name, count)
        .join(TransactionTag, TransactionTag.tag_id == Tag.id)
        .filter(Tag.user_id == user_id)
        .group_by(Tag.id, Tag.name)
        .order_by(count.desc(), func.lower(Tag.name))
        .all()
    ]
